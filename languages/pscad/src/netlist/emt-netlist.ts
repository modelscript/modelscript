// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Extracts a structured EmtNetlist from a parsed PscxProject.
 *
 * Resolves connectivity across buses, components, and wires into
 * electrical branches ready for the Dommel companion solver.
 */

import { readDefinitionForm } from "../model/definition-form.js";
import {
  getExternalLibraryRevisionKey,
  registeredExternalDefinitions,
  registeredPscadSourceEntries,
} from "../model/workspace-registry.js";
import { computePortWorldPosition, parsePscx } from "../parser/pscx-parser.js";
import { solveTLineOrCableDefn, type PscxCableDefn, type PscxTLineDefn } from "../parser/tline-cable-parser.js";
import { compileCStep } from "../script/c-codegen.js";
import { compileFortranSegment } from "../script/fortran-codegen.js";
import { parseBranchSegment } from "../script/script-parser.js";
import { LineConstantsSolver } from "../solver/line-constants.js";
import type {
  EmtBranch,
  EmtBus,
  EmtControlBlock,
  EmtConverterBridge,
  EmtCurrentSource,
  EmtCustomFortranBlock,
  EmtFault,
  EmtFmuInstance,
  EmtInductionMachine,
  EmtNetlist,
  EmtProtectionRelay,
  EmtSource,
  EmtSurgeArrester,
  EmtSynchronousMachine,
  EmtTransformer,
  EmtTransmissionLine,
  PscxComponent,
  PscxModule,
  PscxProject,
} from "../types.js";
import {
  copyParamScope,
  evalParamExpr,
  evalParamExprInUnit,
  resolveParamBag,
  setScopeParam,
  type ParamScope,
  type ParamUnit,
} from "./param-eval.js";

const EXTERNAL_PROJECT_CACHE_LIMIT = 32;
const externalProjectCacheByUri = new Map<string, { text: string; project: PscxProject | null }>();

function getOrParseExternalProject(uri: string, text: string): PscxProject | null {
  const cached = externalProjectCacheByUri.get(uri);
  if (cached && cached.text === text) {
    externalProjectCacheByUri.delete(uri);
    externalProjectCacheByUri.set(uri, cached);
    return cached.project;
  }
  let parsed: PscxProject | null;
  try {
    parsed = parsePscx(text);
  } catch {
    parsed = null;
  }
  if (externalProjectCacheByUri.size >= EXTERNAL_PROJECT_CACHE_LIMIT) {
    const oldest = externalProjectCacheByUri.keys().next().value;
    if (oldest !== undefined) externalProjectCacheByUri.delete(oldest);
  }
  externalProjectCacheByUri.set(uri, { text, project: parsed });
  return parsed;
}

/**
 * Resolves a user-definition reference to its schematic module: first within the project itself,
 * then in library projects registered with the workspace (`Lib:Name` references).
 */
export function resolveSubModule(project: PscxProject, rawDefn: string): PscxModule | undefined {
  const idx = rawDefn.indexOf(":");
  const lib = idx >= 0 ? rawDefn.slice(0, idx) : "";
  const clean = idx >= 0 ? rawDefn.slice(idx + 1) : rawDefn;
  if (lib === "master") return undefined;
  const local = project.subModules.get(clean) ?? project.subModules.get(rawDefn);
  if (local) return local;
  if (!lib) return undefined;

  const lowerLib = lib.toLowerCase();
  const entries = registeredPscadSourceEntries();
  // Pass 1: Check entries whose root `<project name="...">` matches `lib` first.
  for (const entry of entries) {
    if (entry.name && entry.name.toLowerCase() === lowerLib) {
      const ext = getOrParseExternalProject(entry.uri, entry.text);
      const m = ext?.subModules.get(clean);
      if (m) return m;
    }
  }
  // Pass 2: Fallback to remaining non-project library sources (never re-parsing the edited project itself or master.pslx).
  const lowerProj = project.name?.toLowerCase();
  for (const entry of entries) {
    if (entry.uri.toLowerCase().endsWith("master.pslx")) continue;
    if (entry.name) {
      const ln = entry.name.toLowerCase();
      if (ln === lowerLib || ln === "master") continue;
      if (lowerProj && ln === lowerProj && ln !== lowerLib) continue;
    }
    const ext = getOrParseExternalProject(entry.uri, entry.text);
    const m = ext?.subModules.get(clean);
    if (m) return m;
  }
  return undefined;
}

interface CachedSubmoduleDelta {
  addedBuses: Array<[string, EmtBus]>;
  parentBusAttachments: Array<[string, string[]]>;
  branches: EmtBranch[];
  transformers: EmtTransformer[];
  transmissionLines: EmtTransmissionLine[];
  fmuInstances: EmtFmuInstance[];
  sources: EmtSource[];
  currentSources: EmtCurrentSource[];
  faults: EmtFault[];
  surgeArresters: EmtSurgeArrester[];
  synchronousMachines: EmtSynchronousMachine[];
  inductionMachines: EmtInductionMachine[];
  converterBridges: EmtConverterBridge[];
  protectionRelays: EmtProtectionRelay[];
  controlBlocks: EmtControlBlock[];
  vectorBlocks: EmtControlBlock[];
  customFortranBlocks: EmtCustomFortranBlock[];
  pgbChannels: NonNullable<EmtNetlist["pgbChannels"]>;
  graphFrames: NonNullable<EmtNetlist["graphFrames"]>;
  voltageDependentLoads: NonNullable<EmtNetlist["voltageDependentLoads"]>;
  assumptions: string[];
}

const externalSubmoduleDeltaCache = new WeakMap<PscxModule, Map<string, CachedSubmoduleDelta>>();

/**
 * Extracts a structured `EmtNetlist` from a parsed `PscxProject`, recursively flattening
 * hierarchical sub-modules, snapping geometric wire/ground pins, and classifying electrical
 * and CSMF control components.
 */
const WIRE_TOUCH_TOLERANCE = 4;
const PHASE_SUFFIX = ["A", "B", "C"] as const;

function segDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const u = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + u * dx), p.y - (a.y + u * dy));
}

const SPATIAL_GRID_CELL = 36;

function netGridKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

function addSegToNetGrid<T>(
  grid: Map<string, T[]>,
  a: { x: number; y: number },
  b: { x: number; y: number },
  item: T,
): void {
  const minCx = Math.floor(Math.min(a.x, b.x) / SPATIAL_GRID_CELL);
  const maxCx = Math.floor(Math.max(a.x, b.x) / SPATIAL_GRID_CELL);
  const minCy = Math.floor(Math.min(a.y, b.y) / SPATIAL_GRID_CELL);
  const maxCy = Math.floor(Math.max(a.y, b.y) / SPATIAL_GRID_CELL);
  const spanX = maxCx - minCx;
  const spanY = maxCy - minCy;
  if ((spanX + 1) * (spanY + 1) <= 64) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = netGridKey(cx, cy);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(item);
      }
    }
    return;
  }
  const steps = Math.max(spanX, spanY, 1) * 2;
  const visited = new Set<string>();
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const cx = Math.floor((a.x + (b.x - a.x) * t) / SPATIAL_GRID_CELL);
    const cy = Math.floor((a.y + (b.y - a.y) * t) / SPATIAL_GRID_CELL);
    const key = netGridKey(cx, cy);
    if (visited.has(key)) continue;
    visited.add(key);
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(item);
  }
}

const wireNetsCache = new WeakMap<PscxModule, string[][]>();

/** Returns, per wire index, the union of connected port ids across its whole electrical net. */
function mergeWireNets(mod: PscxModule): string[][] {
  const cached = wireNetsCache.get(mod);
  if (cached) return cached;
  const n = mod.wires.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const byPort = new Map<string, number>();
  mod.wires.forEach((w, i) => {
    for (const p of w.connectedPortIds) {
      const other = byPort.get(p);
      if (other === undefined) byPort.set(p, i);
      else union(i, other);
    }
  });

  type WireSegEntry = { wireIdx: number; a: { x: number; y: number }; b: { x: number; y: number } };
  const segGrid = new Map<string, WireSegEntry[]>();
  for (let i = 0; i < n; i++) {
    const wi = mod.wires[i]!;
    if (wi.vertices.length < 2) continue;
    for (let k = 0; k < wi.vertices.length - 1; k++) {
      const a = wi.vertices[k]!;
      const b = wi.vertices[k + 1]!;
      addSegToNetGrid(segGrid, a, b, { wireIdx: i, a, b });
    }
  }

  for (let i = 0; i < n; i++) {
    const wi = mod.wires[i]!;
    if (wi.vertices.length < 2) continue;
    const ends = [wi.vertices[0], wi.vertices[wi.vertices.length - 1]];
    for (const e of ends) {
      if (!e) continue;
      const cx = Math.floor(e.x / SPATIAL_GRID_CELL);
      const cy = Math.floor(e.y / SPATIAL_GRID_CELL);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = segGrid.get(netGridKey(cx + dx, cy + dy));
          if (!bucket) continue;
          for (const seg of bucket) {
            if (seg.wireIdx !== i && find(i) !== find(seg.wireIdx)) {
              if (segDist(e, seg.a, seg.b) <= WIRE_TOUCH_TOLERANCE) {
                union(i, seg.wireIdx);
              }
            }
          }
        }
      }
    }
  }

  const ports = new Map<number, Set<string>>();
  mod.wires.forEach((w, i) => {
    const r = find(i);
    const s = ports.get(r) ?? new Set<string>();
    for (const p of w.connectedPortIds) s.add(p);
    ports.set(r, s);
  });
  const res = mod.wires.map((_, i) => [...ports.get(find(i))!]);
  wireNetsCache.set(mod, res);
  return res;
}

function fnv1aHash(str: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${h.toString(16)}_${str.length}`;
}

interface PscadIncrementalCacheState {
  xmlNetlistCache: Map<string, EmtNetlist>;
  compiledScriptCache: Map<string, ReturnType<typeof compileFortranSegment> | ReturnType<typeof compileCStep>>;
  hits: number;
  misses: number;
  definitionScriptHits: number;
  definitionScriptMisses: number;
}

const incrementalCache: PscadIncrementalCacheState = {
  xmlNetlistCache: new Map(),
  compiledScriptCache: new Map(),
  hits: 0,
  misses: 0,
  definitionScriptHits: 0,
  definitionScriptMisses: 0,
};

export function getPscadIncrementalStats() {
  return {
    xmlEntries: incrementalCache.xmlNetlistCache.size,
    definitionScriptEntries: incrementalCache.compiledScriptCache.size,
    hits: incrementalCache.hits,
    misses: incrementalCache.misses,
    definitionScriptHits: incrementalCache.definitionScriptHits,
    definitionScriptMisses: incrementalCache.definitionScriptMisses,
  };
}

export function clearPscadIncrementalCache(): void {
  incrementalCache.xmlNetlistCache.clear();
  incrementalCache.compiledScriptCache.clear();
  incrementalCache.hits = 0;
  incrementalCache.misses = 0;
  incrementalCache.definitionScriptHits = 0;
  incrementalCache.definitionScriptMisses = 0;
}

function normalizeScriptParams(parameters: Record<string, string | number>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(parameters)) {
    if (typeof v === "string") {
      const stripped = v.replace(/\s*\[[^\]]*\]\s*$/, "").trim();
      const num = Number(stripped);
      out[k] = stripped !== "" && Number.isFinite(num) ? num : stripped;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function getCompiledFortranCached(
  content: string,
  parameters: Record<string, string | number>,
): ReturnType<typeof compileFortranSegment> {
  const normParams = normalizeScriptParams(parameters);
  const key = `F:${fnv1aHash(content)}:${JSON.stringify(normParams)}`;
  const hit = incrementalCache.compiledScriptCache.get(key) as ReturnType<typeof compileFortranSegment> | undefined;
  if (hit) {
    incrementalCache.definitionScriptHits++;
    return hit;
  }
  incrementalCache.definitionScriptMisses++;
  const compiled = compileFortranSegment(content, normParams);
  if (incrementalCache.compiledScriptCache.size > 512) incrementalCache.compiledScriptCache.clear();
  incrementalCache.compiledScriptCache.set(key, compiled);
  return compiled;
}

function getCompiledCCached(
  content: string,
  parameters: Record<string, string | number>,
): ReturnType<typeof compileCStep> {
  const normParams = normalizeScriptParams(parameters);
  const key = `C:${fnv1aHash(content)}:${JSON.stringify(normParams)}`;
  const hit = incrementalCache.compiledScriptCache.get(key) as ReturnType<typeof compileCStep> | undefined;
  if (hit) {
    incrementalCache.definitionScriptHits++;
    return hit;
  }
  incrementalCache.definitionScriptMisses++;
  const compiled = compileCStep(content, normParams);
  if (incrementalCache.compiledScriptCache.size > 512) incrementalCache.compiledScriptCache.clear();
  incrementalCache.compiledScriptCache.set(key, compiled);
  return compiled;
}

const RE_WORD_NOT = /^NOT\b/i;
const RE_WORD_AND = /^AND\b/i;
const RE_WORD_OR = /^OR\b/i;
const RE_COND_NUM = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const RE_COND_ID = /^\$?[A-Za-z_][A-Za-z0-9_]*/;
const extParamCondsCache = new WeakMap<object, Record<string, string> | null>();

function evalParameterConditionWithScope(condRaw: string, valScope: Map<string, number | string>): boolean {
  const src = condRaw.trim();
  if (!src || src === "1" || /^true$/i.test(src)) return true;
  if (src === "0" || /^false$/i.test(src)) return false;

  let i = 0;
  const peek = () => src[i] ?? "";
  const ws = () => {
    while (
      i < src.length &&
      (src.charCodeAt(i) === 32 || src.charCodeAt(i) === 9 || src.charCodeAt(i) === 10 || src.charCodeAt(i) === 13)
    ) {
      i++;
    }
  };
  const matchWord = (re: RegExp) => {
    const m = re.exec(src.slice(i));
    if (m) {
      i += m[0].length;
      return true;
    }
    return false;
  };

  const parseAtom = (): number | string | boolean => {
    ws();
    if (peek() === "(") {
      i++;
      const v = parseOr();
      ws();
      if (peek() === ")") i++;
      return v;
    }
    if (peek() === "!") {
      i++;
      return !parseAtom();
    }
    if (matchWord(RE_WORD_NOT)) return !parseAtom();
    if (peek() === '"' || peek() === "'") {
      const q = src[i++]!;
      const start = i;
      while (i < src.length && src[i] !== q) i++;
      const s = src.slice(start, i);
      if (src[i] === q) i++;
      return s;
    }
    const num = RE_COND_NUM.exec(src.slice(i));
    if (num) {
      i += num[0].length;
      return Number(num[0]);
    }
    const id = RE_COND_ID.exec(src.slice(i));
    if (id) {
      const name = id[0];
      i += name.length;
      if (/^true$/i.test(name)) return true;
      if (/^false$/i.test(name)) return false;
      const v = valScope.get(name) ?? (name.startsWith("$") ? valScope.get(name.slice(1)) : undefined);
      return v ?? 0;
    }
    i++;
    return true;
  };

  const parseCmp = (): number | string | boolean => {
    const left = parseAtom();
    ws();
    for (const op of ["==", "!=", "<=", ">=", "<", ">", "="] as const) {
      if (src.startsWith(op, i)) {
        i += op.length;
        const right = parseAtom();
        const ln = Number(left);
        const rn = Number(right);
        const bothNum =
          Number.isFinite(ln) && Number.isFinite(rn) && String(left).trim() !== "" && String(right).trim() !== "";
        if (op === "==" || op === "=") return bothNum ? ln === rn : String(left) === String(right);
        if (op === "!=") return bothNum ? ln !== rn : String(left) !== String(right);
        if (op === "<") return ln < rn;
        if (op === "<=") return ln <= rn;
        if (op === ">") return ln > rn;
        if (op === ">=") return ln >= rn;
      }
    }
    return left;
  };

  const parseAnd = (): boolean => {
    let v = Boolean(parseCmp());
    for (;;) {
      ws();
      if (src.startsWith("&&", i)) {
        i += 2;
        v = Boolean(parseCmp()) && v;
      } else if (matchWord(RE_WORD_AND)) {
        v = Boolean(parseCmp()) && v;
      } else return v;
    }
  };

  const parseOr = (): boolean => {
    let v = parseAnd();
    for (;;) {
      ws();
      if (src.startsWith("||", i)) {
        i += 2;
        v = parseAnd() || v;
      } else if (matchWord(RE_WORD_OR)) {
        v = parseAnd() || v;
      } else return v;
    }
  };

  try {
    return parseOr();
  } catch {
    return true;
  }
}

function getDefinitionParamConditions(
  project: PscxProject,
  rawDefn: string,
  cleanDefn: string,
  extLookup?: ReturnType<typeof registeredExternalDefinitions>,
): Record<string, string> | undefined {
  const localGraphic = project.definitions?.get(cleanDefn) ?? project.definitions?.get(rawDefn);
  if (localGraphic?.parameterConditions) return localGraphic.parameterConditions;
  const colon = rawDefn.indexOf(":");
  if (colon >= 0) {
    const lib = rawDefn.slice(0, colon);
    const ext = (extLookup ?? registeredExternalDefinitions())?.(lib, cleanDefn);
    if (ext) {
      const cached = extParamCondsCache.get(ext);
      if (cached !== undefined) return cached ?? undefined;
      const form = readDefinitionForm(ext);
      if (form) {
        const conds: Record<string, string> = {};
        for (const cat of form.categories) {
          for (const fp of cat.parameters) {
            if (fp.cond) conds[fp.name] = fp.cond;
          }
        }
        const result = Object.keys(conds).length > 0 ? conds : null;
        extParamCondsCache.set(ext, result);
        return result ?? undefined;
      }
      extParamCondsCache.set(ext, null);
    }
  }
  return undefined;
}

function expandGlobalSubstitutions(
  rawParams: Record<string, string | number>,
  globalSubs: Record<string, string> | undefined,
): Record<string, string | number> {
  if (!globalSubs) return rawParams;
  let changed = false;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(rawParams)) {
    if (typeof v === "string") {
      const t = v.trim();
      const bare = t.startsWith("$") ? t.slice(1) : t;
      const sub = globalSubs[t] ?? globalSubs[bare];
      if (sub !== undefined) {
        out[k] = sub;
        changed = true;
        continue;
      }
    }
    out[k] = v;
  }
  return changed ? out : rawParams;
}

function filterAndResolveParameters(
  rawParams: Record<string, string | number>,
  conds: Record<string, string> | undefined,
  scope: ParamScope,
  globalSubs?: Record<string, string>,
): { effectiveRawParams: Record<string, string | number>; resolvedParams: Record<string, string | number> } {
  const expandedParams = expandGlobalSubstitutions(rawParams, globalSubs);
  if (!conds) {
    return { effectiveRawParams: expandedParams, resolvedParams: resolveParamBag(expandedParams, scope) };
  }
  let hasActiveCond = false;
  for (const k in expandedParams) {
    const cond = conds[k];
    if (cond) {
      const trimmed = cond.trim();
      if (trimmed && trimmed !== "1" && !/^true$/i.test(trimmed)) {
        hasActiveCond = true;
        break;
      }
    }
  }
  if (!hasActiveCond) {
    return { effectiveRawParams: expandedParams, resolvedParams: resolveParamBag(expandedParams, scope) };
  }

  const valScope = new Map<string, number | string>();
  for (const [k, v] of scope) valScope.set(k, v);
  const evalNumByKey: Record<string, number | undefined> = {};
  for (const [k, v] of Object.entries(expandedParams)) {
    const n = evalParamExpr(v, scope);
    evalNumByKey[k] = n;
    valScope.set(k, n !== undefined ? n : String(v));
  }

  const effectiveRawParams: Record<string, string | number> = {};
  const resolvedParams: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(expandedParams)) {
    const cond = conds[k];
    if (cond && !evalParameterConditionWithScope(cond, valScope)) {
      continue;
    }
    effectiveRawParams[k] = v;
    const n = evalNumByKey[k];
    resolvedParams[k] = n === undefined ? v : n;
  }
  return { effectiveRawParams, resolvedParams };
}

function polyMul(a: number[], b: number[]): number[] {
  const res = new Array<number>(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      res[i + j]! += a[i]! * b[j]!;
    }
  }
  return res;
}

function polyPow(base: number[], exp: number): number[] {
  let res = [1];
  for (let i = 0; i < exp; i++) res = polyMul(res, base);
  return res;
}

function synthesizeTransFiltParams(params: Record<string, number>, defaultF0Hz: number): void {
  const order = Math.max(1, Math.min(8, Math.round(params["Order"] ?? 1)));
  const band = Math.round(params["Band"] ?? 1); // 1=LP, 2=HP, 3=BP, 4=Notch/BS
  const filtType = Math.round(params["Type"] ?? 1); // 1=Butterworth, 2=Chebyshev
  const gain = params["G"] ?? params["Gain"] ?? params["K"] ?? 1;
  const fBase = Math.max(0.01, params["FBase"] ?? params["Fc"] ?? defaultF0Hz);
  const fLow = Math.max(0.01, params["Flow"] ?? fBase * 0.8);
  const fUp = Math.max(fLow + 0.01, params["Fup"] ?? fBase * 1.25);
  const qFactor = Math.max(0.1, params["Q"] ?? (band === 3 || band === 4 ? fBase / Math.max(1, fUp - fLow) : 10));
  const rippleDb = Math.max(0.01, params["PRip"] ?? 0.5);

  // Build normalized s_norm prototype denominator D(s_norm) = sum c_k s_norm^k
  let denom = [1];
  const isCheb = filtType === 2;
  let eps = 0;
  let beta = 0;
  if (isCheb) {
    eps = Math.sqrt(Math.pow(10, rippleDb / 10) - 1);
    beta = Math.asinh(1 / eps) / order;
  }
  const pairs = Math.floor(order / 2);
  for (let k = 0; k < pairs; k++) {
    const phi = (Math.PI * (2 * k + 1)) / (2 * order);
    if (isCheb) {
      const sigma = -Math.sinh(beta) * Math.sin(phi);
      const omega = Math.cosh(beta) * Math.cos(phi);
      denom = polyMul(denom, [sigma * sigma + omega * omega, -2 * sigma, 1]);
    } else {
      const zeta = Math.sin(phi);
      denom = polyMul(denom, [1, 2 * zeta, 1]);
    }
  }
  if (order % 2 === 1) {
    const sigma0 = isCheb ? Math.sinh(beta) : 1;
    denom = polyMul(denom, [sigma0, 1]);
  }
  const c0 = denom[0]!;
  const dcGainFactor = isCheb && order % 2 === 0 ? 1 / Math.sqrt(1 + eps * eps) : 1;

  let bCoeffs: number[];
  let aCoeffs: number[];
  const wc = 2 * Math.PI * fBase;

  if (band === 2) {
    // High-pass: s_norm -> wc / s
    aCoeffs = denom
      .slice()
      .reverse()
      .map((c, k) => c / Math.pow(wc, k));
    bCoeffs = new Array<number>(order + 1).fill(0);
    bCoeffs[order] = (gain * dcGainFactor * c0) / Math.pow(wc, order);
  } else if (band === 3) {
    // Band-pass: s_norm -> (s^2 + w0^2) / (BW * s)
    const w0 = params["Flow"] !== undefined && params["Fup"] !== undefined ? 2 * Math.PI * Math.sqrt(fLow * fUp) : wc;
    const bw = params["Flow"] !== undefined && params["Fup"] !== undefined ? 2 * Math.PI * (fUp - fLow) : w0 / qFactor;
    aCoeffs = new Array<number>(2 * order + 1).fill(0);
    for (let k = 0; k <= order; k++) {
      const term = polyMul(polyPow([w0 * w0, 0, 1], k), polyPow([0, bw], order - k));
      for (let m = 0; m < term.length; m++) aCoeffs[m]! += denom[k]! * term[m]!;
    }
    bCoeffs = polyPow([0, bw], order).map((c) => c * gain * dcGainFactor * c0);
  } else if (band === 4) {
    // Notch / Band-stop: s_norm -> (BW * s) / (s^2 + w0^2)
    const w0 = params["Flow"] !== undefined && params["Fup"] !== undefined ? 2 * Math.PI * Math.sqrt(fLow * fUp) : wc;
    const bw = params["Flow"] !== undefined && params["Fup"] !== undefined ? 2 * Math.PI * (fUp - fLow) : w0 / qFactor;
    aCoeffs = new Array<number>(2 * order + 1).fill(0);
    for (let k = 0; k <= order; k++) {
      const term = polyMul(polyPow([0, bw], k), polyPow([w0 * w0, 0, 1], order - k));
      for (let m = 0; m < term.length; m++) aCoeffs[m]! += denom[k]! * term[m]!;
    }
    bCoeffs = polyPow([w0 * w0, 0, 1], order).map((c) => c * gain * dcGainFactor * c0);
  } else {
    // Low-pass (Band === 1)
    aCoeffs = denom.map((c, k) => c / Math.pow(wc, k));
    bCoeffs = [gain * dcGainFactor * c0];
  }

  const norm0 = aCoeffs[0] || 1;
  for (let k = 0; k < aCoeffs.length; k++) {
    params[`A${k}`] = aCoeffs[k]! / norm0;
  }
  for (let k = 0; k < bCoeffs.length; k++) {
    params[`B${k}`] = bCoeffs[k]! / norm0;
  }
  // Ensure B1/B2/A1/A2 keys exist explicitly up to order 2
  params["A0"] ??= 1;
  params["A1"] ??= 0;
  params["B0"] ??= 0;
  params["B1"] ??= 0;
}

/**
 * Fast-path CST-to-`EmtNetlist` lowering directly from a raw PSCAD `.pscx` XML string.
 * Skips line/column indexing, SVG/graphics string extraction, and FlyBy/Check documentation
 * parsing via `parsePscxCst(xmlSource, { headless: true })`, with Salsa-style hash memoization.
 */
export function extractEmtNetlistFromXml(xmlSource: string): EmtNetlist {
  const key = fnv1aHash(xmlSource);
  const cached = incrementalCache.xmlNetlistCache.get(key);
  if (cached) {
    incrementalCache.hits++;
    return cached;
  }
  incrementalCache.misses++;
  const project = parsePscx(xmlSource, { headless: true });
  const netlist = extractEmtNetlist(project);
  if (incrementalCache.xmlNetlistCache.size > 64) incrementalCache.xmlNetlistCache.clear();
  incrementalCache.xmlNetlistCache.set(key, netlist);
  return netlist;
}

export function extractEmtNetlist(project: PscxProject, options?: { fastLint?: boolean }): EmtNetlist {
  const fastLint = Boolean(options?.fastLint);
  const buses = new Map<string, EmtBus>();
  const branches: EmtBranch[] = [];
  const transformers: EmtTransformer[] = [];
  const transmissionLines: EmtTransmissionLine[] = [];
  const fmuInstances: EmtFmuInstance[] = [];
  const sources: EmtSource[] = [];
  const assumptions: string[] = [];
  const faults: EmtFault[] = [];
  const surgeArresters: EmtSurgeArrester[] = [];
  const synchronousMachines: EmtSynchronousMachine[] = [];
  const inductionMachines: EmtInductionMachine[] = [];
  const converterBridges: EmtConverterBridge[] = [];
  const protectionRelays: EmtProtectionRelay[] = [];
  const controlBlocks: EmtControlBlock[] = [];
  const currentSources: EmtCurrentSource[] = [];
  const pgbChannels: NonNullable<EmtNetlist["pgbChannels"]> = [];
  const graphFrames: NonNullable<EmtNetlist["graphFrames"]> = [];
  const voltageDependentLoads: NonNullable<EmtNetlist["voltageDependentLoads"]> = [];
  const customFortranBlocks: EmtCustomFortranBlock[] = [];
  const vectorBlocks: EmtControlBlock[] = [];
  const extLookup = registeredExternalDefinitions();
  const extLibRevKey = getExternalLibraryRevisionKey(project.name);
  const condsCacheByDef = new Map<string, Record<string, string> | undefined>();
  const subModByDefCache = new Map<string, PscxModule | undefined>();
  let virtualBusCounter = 1;

  /**
   * Recursively elaborates a single PSCAD schematic module (`mod`) under hierarchical `prefix`,
   * stitching boundary ports (`port` / `xnode`) to parent buses via `boundaryBusOverrides`.
   */
  function processModule(
    mod: PscxModule,
    prefix: string,
    boundaryBusOverrides: Map<string, string>,
    visitedDefs: Set<string>,
    scope: ParamScope = new Map(),
    signalBoundaryOverrides: Map<string, string> = new Map(),
  ): void {
    let localVirtualBusCounter = 1;
    const nextVirtualBusNum = (): number => (prefix ? localVirtualBusCounter++ : virtualBusCounter++);
    const qualifyId = (id: string): string => (prefix ? `${prefix}_${id}` : id);
    // Components in one module can share a display name (e.g. empty `Name` falls back to the definition);
    // qualify those by canvas id so distinct blocks and sub-module instances never collide.
    const instanceNameCounts = new Map<string, number>();
    for (const c of mod.components) {
      const n = c.instanceName || c.id;
      instanceNameCounts.set(n, (instanceNameCounts.get(n) ?? 0) + 1);
    }
    const localName = (c: PscxComponent): string => {
      const n = c.instanceName || c.id;
      return (instanceNameCounts.get(n) ?? 1) > 1 ? `${n}_${c.id}` : n;
    };

    // 1. Register explicit buses (remapping boundary buses if matched in boundaryBusOverrides)
    const localBusIdToNetlistBus = new Map<string, string>();
    for (const b of mod.buses) {
      const overrideBus =
        boundaryBusOverrides.get(b.id) ??
        boundaryBusOverrides.get(b.name) ??
        boundaryBusOverrides.get(b.name.toLowerCase());
      if (overrideBus) {
        localBusIdToNetlistBus.set(b.id, overrideBus);
        continue;
      }
      const qBusId = qualifyId(b.id);
      localBusIdToNetlistBus.set(b.id, qBusId);
      if (!buses.has(qBusId)) {
        buses.set(qBusId, {
          id: qBusId,
          name: prefix ? `${prefix}.${b.name}` : b.name,
          baseKv: b.voltageBaseKv ?? 230.0,
          phaseCount: b.phaseCount,
          connectedBranchIds: [],
          explicitBaseKv: b.voltageBaseKv !== undefined && b.voltageBaseKv > 0,
        });
      }
    }

    // Identify ground component ports, signal ports, and CSMF block output ports
    const groundPortIds = new Set<string>();
    const signalPortIds = new Set<string>();
    const signalOutPortToBlockId = new Map<string, string>();
    const portToComponentId = new Map<string, string>();
    const groundPositions: { x: number; y: number }[] = [];

    for (const cmp of mod.components) {
      const defn = cmp.definitionName.toLowerCase();
      const isPark = defn.endsWith(":abcdq0");
      const parkInverse = isPark && Number(cmp.parameters["IDir"] ?? 1) === 0;
      const isMerge = defn.endsWith(":datamerge");
      const qCmpIdForMap = qualifyId(cmp.id);
      for (const port of cmp.ports) {
        portToComponentId.set(port.id, qCmpIdForMap);
        if (port.kind === "signal" || isPark || isMerge) {
          signalPortIds.add(port.id);
          const qn = qualifyId(localName(cmp));
          if (isPark) {
            // Forward: p5 = d, dq0 = q. Inverse: p4 = a, dq0 = b, p3 = c.
            const outs: Record<string, string> = parkInverse
              ? { p4: `${qn}_phaseA`, dq0: `${qn}_phaseB`, p3: `${qn}_phaseC` }
              : { p5: qn, dq0: `${qn}_q` };
            const o = outs[port.name];
            if (o) signalOutPortToBlockId.set(port.id, o);
          } else if (defn.endsWith(":multimeter")) {
            const pLower = port.name.toLowerCase();
            if (pLower === "p") signalOutPortToBlockId.set(port.id, `${qn}_P`);
            else if (pLower === "q") signalOutPortToBlockId.set(port.id, `${qn}_Q`);
            else if (pLower === "v" || pLower === "vrms") signalOutPortToBlockId.set(port.id, `${qn}_Vrms`);
            else if (pLower === "i" || pLower === "irms") signalOutPortToBlockId.set(port.id, `${qn}_Irms`);
            else if (pLower === "ia") signalOutPortToBlockId.set(port.id, `${qn}_phaseA`);
            else if (pLower === "ib") signalOutPortToBlockId.set(port.id, `${qn}_phaseB`);
            else if (pLower === "ic") signalOutPortToBlockId.set(port.id, `${qn}_phaseC`);
            else if (pLower === "va") signalOutPortToBlockId.set(port.id, `${qn}_V_phaseA`);
            else if (pLower === "vb") signalOutPortToBlockId.set(port.id, `${qn}_V_phaseB`);
            else if (pLower === "vc") signalOutPortToBlockId.set(port.id, `${qn}_V_phaseC`);
          } else if (defn.endsWith(":import")) {
            const impName = String(cmp.parameters["Name"] ?? cmp.instanceName ?? "").trim();
            const boundSig = signalBoundaryOverrides.get(impName) ?? signalBoundaryOverrides.get(impName.toLowerCase());
            if (boundSig) {
              signalOutPortToBlockId.set(port.id, boundSig);
            } else if (port.name.toLowerCase() === "out") {
              signalOutPortToBlockId.set(port.id, qn);
            }
          } else {
            const pLower = port.name.toLowerCase();
            if (pLower === "out" || pLower === "dq0") {
              signalOutPortToBlockId.set(port.id, qn);
            }
          }
        }
      }

      // Check if definition has custom Fortran script segments (<segment name="Fortran">, "Dsdyn", or "Dsout")
      const cleanDef = (
        cmp.definitionName.includes(":") ? cmp.definitionName.split(":").pop()! : cmp.definitionName
      ).toLowerCase();
      const defGraphic = project.definitions?.get(cleanDef) ?? project.definitions?.get(cmp.definitionName);
      const fortranSeg = defGraphic?.scriptSegments?.get("fortran") ?? defGraphic?.scriptSegments?.get("dsdyn");
      const dsoutSeg = defGraphic?.scriptSegments?.get("dsout");
      const compiledSegments = [];
      for (const seg of [fortranSeg, dsoutSeg]) {
        if (seg?.content) {
          try {
            compiledSegments.push(getCompiledFortranCached(seg.content, cmp.parameters));
          } catch {
            // Handled during component processing
          }
        }
      }
      if (compiledSegments.length > 0) {
        const qn = qualifyId(localName(cmp));
        const allAssigned = Array.from(new Set(compiledSegments.flatMap((c) => c.assignedPorts)));
        const allReferenced = Array.from(new Set(compiledSegments.flatMap((c) => c.referencedPorts)));
        for (const port of cmp.ports) {
          const isAssigned = allAssigned.some((p) => p.toLowerCase() === port.name.toLowerCase());
          const isReferenced = allReferenced.some((p) => p.toLowerCase() === port.name.toLowerCase());
          if (isAssigned || isReferenced || port.kind === "signal") {
            signalPortIds.add(port.id);
          }
          if (isAssigned) {
            const outSigId = `${qn}_${port.name}`;
            signalOutPortToBlockId.set(port.id, outSigId);
            if (allAssigned.length === 1) {
              signalOutPortToBlockId.set(port.id, qn);
            }
          }
        }
      }
      if (defn.includes("ground") || defn === "gnd" || defn.endsWith(":ground")) {
        groundPositions.push({ x: cmp.position.x, y: cmp.position.y });
        for (const port of cmp.ports) {
          groundPortIds.add(port.id);
          if (port.position) {
            groundPositions.push({
              x: cmp.position.x + port.position.x,
              y: cmp.position.y + port.position.y,
            });
          }
        }
      }
    }

    // Map port ID to connected bus ID via electrical wires
    const portToBusMap = new Map<string, string>();
    for (const gPortId of groundPortIds) {
      portToBusMap.set(gPortId, "0");
    }

    // Check if any boundary port component (<User defn="port" / "xnode">) maps to parent boundary bus
    for (const cmp of mod.components) {
      const cleanDef = (
        cmp.definitionName.includes(":") ? cmp.definitionName.split(":").pop()! : cmp.definitionName
      ).toLowerCase();
      if (cleanDef === "port" || cleanDef === "xnode") {
        const pName = cmp.instanceName || String(cmp.parameters["Name"] ?? cmp.parameters["name"] ?? "");
        const boundBus = boundaryBusOverrides.get(pName) ?? boundaryBusOverrides.get(pName.toLowerCase());
        if (boundBus) {
          for (const pt of cmp.ports) {
            portToBusMap.set(pt.id, boundBus);
          }
        }
      }
    }

    // Check if any component port coincides directly with a ground symbol pin
    if (groundPositions.length > 0) {
      for (const cmp of mod.components) {
        for (const port of cmp.ports) {
          if (port.kind === "signal") continue;
          const px = cmp.position.x + (port.position?.x ?? 0);
          const py = cmp.position.y + (port.position?.y ?? 0);
          for (const gp of groundPositions) {
            if (Math.hypot(px - gp.x, py - gp.y) <= 15.0) {
              portToBusMap.set(port.id, "0");
              break;
            }
          }
        }
      }
    }

    // Also build a signal port connectivity map: inputSignalPortId -> upstreamBlockId
    const signalPortSourceMap = new Map<string, string>();
    /** Data-label name -> id of the block driving that label within this module. */
    const labelSignalSource = new Map<string, string>();

    // Merge wires into nets: wires sharing a port, or touching geometrically (T-junctions, end-to-end),
    // are one electrical node. Each wire then sees the full port set of its net.
    const netPorts = mergeWireNets(mod);
    // A block's own output must never be resolved as the source of one of its own inputs.
    const portOwner = new Map<string, string>();
    for (const c of mod.components) for (const pt of c.ports) portOwner.set(pt.id, c.id);
    for (let wi = 0; wi < mod.wires.length; wi++) {
      const wire = { connectedPortIds: netPorts[wi]! };
      if (wire.connectedPortIds.length === 0) continue;

      // Resolve CSMF signal wires
      const connectedSignalOut = wire.connectedPortIds.find((id) => signalOutPortToBlockId.has(id));
      if (connectedSignalOut) {
        const srcBlockId = signalOutPortToBlockId.get(connectedSignalOut)!;
        for (const pId of wire.connectedPortIds) {
          if (
            pId !== connectedSignalOut &&
            signalPortIds.has(pId) &&
            portOwner.get(pId) !== portOwner.get(connectedSignalOut)
          ) {
            signalPortSourceMap.set(pId, srcBlockId);
          }
        }
      }

      // Filter out signal-only wires from electrical bus creation
      const elecPortOrBusIds = wire.connectedPortIds.filter((id) => !signalPortIds.has(id));
      if (elecPortOrBusIds.length === 0) continue;

      // Check if wire touches a ground port
      const touchesGround = elecPortOrBusIds.some((id) => groundPortIds.has(id) || portToBusMap.get(id) === "0");
      if (touchesGround) {
        for (const pId of elecPortOrBusIds) {
          if (!localBusIdToNetlistBus.has(pId)) {
            portToBusMap.set(pId, "0");
          }
        }
        continue;
      }

      // Check if wire connects to an explicit bus
      const explicitLocalBusId = elecPortOrBusIds.find((id) => localBusIdToNetlistBus.has(id));
      if (explicitLocalBusId) {
        const targetNetlistBus = localBusIdToNetlistBus.get(explicitLocalBusId)!;
        for (const pId of elecPortOrBusIds) {
          if (pId !== explicitLocalBusId) {
            portToBusMap.set(pId, targetNetlistBus);
          }
        }
      } else if (elecPortOrBusIds.length >= 2) {
        // Direct component-to-component wire without an explicit <Bus>
        const existingBusId = elecPortOrBusIds.map((id) => portToBusMap.get(id)).find((b) => b !== undefined);
        const sharedBusId = existingBusId ?? qualifyId(`Node_${nextVirtualBusNum()}`);
        if (!buses.has(sharedBusId) && sharedBusId !== "GND" && sharedBusId !== "0") {
          buses.set(sharedBusId, {
            id: sharedBusId,
            name: sharedBusId,
            baseKv: 230.0,
            phaseCount: 3,
            connectedBranchIds: [],
          });
        }
        for (const pId of elecPortOrBusIds) {
          portToBusMap.set(pId, sharedBusId);
        }
      }
    }

    // Also link wireless Data Label / XNode nets across signal and electrical ports
    if (mod.wirelessNets) {
      for (const [netLabel, portList] of Object.entries(mod.wirelessNets)) {
        // The driver is either a block output in the net, or any label port already fed by a wire.
        const driverPort = portList.find((id) => signalOutPortToBlockId.has(id));
        const srcBlockId = driverPort
          ? signalOutPortToBlockId.get(driverPort)
          : portList.map((id) => signalPortSourceMap.get(id)).find((b) => b !== undefined);
        if (srcBlockId) {
          labelSignalSource.set(netLabel, srcBlockId);
          for (const pId of portList) {
            if (pId !== driverPort && signalPortIds.has(pId)) {
              signalPortSourceMap.set(pId, srcBlockId);
            }
          }
        }
        const elecIds = portList.filter((id) => !signalPortIds.has(id));
        if (elecIds.length >= 2) {
          const existingBusId = elecIds.map((id) => portToBusMap.get(id)).find((b) => b !== undefined);
          const sharedBusId = existingBusId ?? qualifyId(netLabel);
          if (!buses.has(sharedBusId) && sharedBusId !== "GND" && sharedBusId !== "0") {
            buses.set(sharedBusId, {
              id: sharedBusId,
              name: sharedBusId,
              baseKv: 230.0,
              phaseCount: 3,
              connectedBranchIds: [],
            });
          }
          for (const pId of elecIds) {
            portToBusMap.set(pId, sharedBusId);
          }
        }
      }
    }

    // Pin abutment: an undriven signal input that sits exactly on another block's signal output is connected
    // to it without a wire (bin_delay's input touches the preceding block's output in the corpus).
    {
      const ABUT_CELL = 2;
      const outGrid = new Map<string, { x: number; y: number; block: string }[]>();
      let outCount = 0;
      const pushOut = (x: number, y: number, block: string) => {
        const key = `${Math.floor(x / ABUT_CELL)},${Math.floor(y / ABUT_CELL)}`;
        let bucket = outGrid.get(key);
        if (!bucket) {
          bucket = [];
          outGrid.set(key, bucket);
        }
        bucket.push({ x, y, block });
        outCount++;
      };
      for (const cmp of mod.components) {
        for (const pt of cmp.ports) {
          const blk = signalOutPortToBlockId.get(pt.id);
          if (!blk) continue;
          const w = computePortWorldPosition(cmp.position, pt.position, cmp.rotation ?? 0, Boolean(cmp.mirror));
          pushOut(w.x, w.y, blk);
        }
      }
      for (const cmp of mod.components) {
        if (!cmp.definitionName.endsWith(":datalabel")) continue;
        for (const pt of cmp.ports) {
          const blk = signalPortSourceMap.get(pt.id);
          if (!blk) continue;
          const w = computePortWorldPosition(cmp.position, pt.position, cmp.rotation ?? 0, Boolean(cmp.mirror));
          pushOut(w.x, w.y, blk);
        }
      }
      if (outCount > 0) {
        for (const cmp of mod.components) {
          for (const pt of cmp.ports) {
            if (pt.kind !== "signal" || pt.name.toLowerCase() === "out" || signalPortSourceMap.has(pt.id)) continue;
            const w = computePortWorldPosition(cmp.position, pt.position, cmp.rotation ?? 0, Boolean(cmp.mirror));
            const cx = Math.floor(w.x / ABUT_CELL);
            const cy = Math.floor(w.y / ABUT_CELL);
            let matchedBlock: string | undefined;
            for (let dx = -1; dx <= 1 && !matchedBlock; dx++) {
              for (let dy = -1; dy <= 1 && !matchedBlock; dy++) {
                const bucket = outGrid.get(`${cx + dx},${cy + dy}`);
                if (!bucket) continue;
                for (const o of bucket) {
                  if (
                    Math.hypot(o.x - w.x, o.y - w.y) <= 1 &&
                    !cmp.ports.some((q) => signalOutPortToBlockId.get(q.id) === o.block)
                  ) {
                    matchedBlock = o.block;
                    break;
                  }
                }
              }
            }
            if (matchedBlock) signalPortSourceMap.set(pt.id, matchedBlock);
          }
        }
      }
    }

    // Bundle taps: `tap` sits on the vector net, `in` feeds the consumer. Index 1/2/3 selects phase A/B/C.
    if (mod.components.some((c) => c.definitionName.toLowerCase().endsWith(":datatap"))) {
      const assignments = new Map<string, string>();
      for (const cmp of mod.components) {
        if (!cmp.definitionName.toLowerCase().endsWith(":datatap")) continue;
        const tapPort = cmp.ports.find((pt) => pt.name === "tap");
        const inPort = cmp.ports.find((pt) => pt.name === "in");
        const src = tapPort ? signalPortSourceMap.get(tapPort.id) : undefined;
        const suffix = PHASE_SUFFIX[Number(cmp.parameters["Index"] ?? 0) - 1];
        if (!inPort || !src || !suffix) continue;
        for (let wi = 0; wi < mod.wires.length; wi++) {
          if (!netPorts[wi]!.includes(inPort.id)) continue;
          for (const pId of netPorts[wi]!) {
            if (pId !== inPort.id && !pId.endsWith("_tap") && signalPortIds.has(pId))
              assignments.set(pId, `${src}_phase${suffix}`);
          }
        }
      }
      for (const [pId, s] of assignments) signalPortSourceMap.set(pId, s);
    }

    function getOrCreateBus(portId?: string, defaultPrefix = "Node", fallbackCmpId?: string): string {
      if (portId && portToBusMap.has(portId)) {
        return portToBusMap.get(portId)!;
      }
      const virtualBusId = qualifyId(`${defaultPrefix}_${nextVirtualBusNum()}`);
      const sourceComponentId = (portId ? portToComponentId.get(portId) : undefined) ?? fallbackCmpId;
      buses.set(virtualBusId, {
        id: virtualBusId,
        name: virtualBusId,
        baseKv: 230.0,
        phaseCount: 3,
        connectedBranchIds: [],
        sourceComponentId,
      });
      if (portId) {
        portToBusMap.set(portId, virtualBusId);
      }
      return virtualBusId;
    }

    // 2. Classify components into sub-module instances, electrical elements, and CSMF control blocks
    const paramInUnit = (
      cmpParams: Record<string, string | number>,
      keys: string[],
      unit: ParamUnit,
    ): number | undefined => {
      for (const k of keys) {
        const raw = cmpParams[k];
        if (raw !== undefined && String(raw).trim() !== "") {
          const val = evalParamExprInUnit(raw, scope, unit);
          if (val !== undefined && Number.isFinite(val)) return val;
        }
      }
      return undefined;
    };
    for (const cmp of mod.components) {
      if (cmp.disabled) {
        continue;
      }
      const rawDefn = cmp.definitionName;
      const cleanDefn = rawDefn.includes(":") ? rawDefn.split(":").pop()! : rawDefn;
      const defn = rawDefn.toLowerCase();
      const lowerClean = cleanDefn.toLowerCase();
      let paramConds: Record<string, string> | undefined;
      if (condsCacheByDef.has(rawDefn)) {
        paramConds = condsCacheByDef.get(rawDefn);
      } else {
        paramConds = getDefinitionParamConditions(project, rawDefn, cleanDefn, extLookup);
        condsCacheByDef.set(rawDefn, paramConds);
      }
      const { effectiveRawParams, resolvedParams: p } = filterAndResolveParameters(
        cmp.parameters,
        paramConds,
        scope,
        project.globalSubstitutions,
      );
      const qCmpId = qualifyId(cmp.id);
      const qInstName = qualifyId(localName(cmp));

      // Check if component is a hierarchical sub-module instance in project.subModules or workspace libraries
      let subMod: PscxModule | undefined;
      if (subModByDefCache.has(rawDefn)) {
        subMod = subModByDefCache.get(rawDefn);
      } else {
        subMod = resolveSubModule(project, rawDefn);
        subModByDefCache.set(rawDefn, subMod);
      }
      if (subMod && !visitedDefs.has(subMod.name)) {
        const subBoundaryMap = new Map<string, string>();
        const subSignalBoundaryMap = new Map<string, string>();
        for (let idx = 0; idx < cmp.ports.length; idx++) {
          const pt = cmp.ports[idx]!;
          if (pt.kind === "signal") {
            const sigSrc = signalPortSourceMap.get(pt.id);
            if (sigSrc) {
              subSignalBoundaryMap.set(pt.name, sigSrc);
              subSignalBoundaryMap.set(pt.name.toLowerCase(), sigSrc);
            }
            continue;
          }
          const connectedParentBus = getOrCreateBus(pt.id, `${cmp.instanceName}_${pt.name}`, qCmpId);
          subBoundaryMap.set(pt.name, connectedParentBus);
          subBoundaryMap.set(pt.name.toLowerCase(), connectedParentBus);
          // Also map by positional bus index if the sub-module bus has the same port name or order
          if (idx < subMod.buses.length) {
            const subBus = subMod.buses[idx]!;
            if (
              subBus.name.toLowerCase() === pt.name.toLowerCase() ||
              subBus.id.toLowerCase() === pt.name.toLowerCase()
            ) {
              subBoundaryMap.set(subBus.id, connectedParentBus);
            }
          }
        }
        const nextVisited = new Set(visitedDefs);
        nextVisited.add(subMod.name);
        // Child scope: global substitutions (already in root scope), definition defaults, then instance overrides.
        const childScope: ParamScope = copyParamScope(scope);
        for (const [k, v] of Object.entries(subMod.parameterDefaults ?? {})) {
          setScopeParam(childScope, k, v, childScope);
        }
        for (const [k, v] of Object.entries(cmp.parameters)) {
          setScopeParam(childScope, k, v, scope);
        }

        const isExternalSubModule = !project.subModules.has(subMod.name) && !project.subModules.has(rawDefn);
        if (isExternalSubModule) {
          const boundarySig = [...subBoundaryMap.entries()].map(([k, v]) => `${k}=${v}`).join(";");
          const signalBoundarySig = [...subSignalBoundaryMap.entries()].map(([k, v]) => `${k}=${v}`).join(";");
          const scopeSig = [...childScope.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${k}=${v}`)
            .join(";");
          const visitedSig = [...nextVisited].sort().join(",");
          const deltaKey = `${qInstName}|${fastLint ? 1 : 0}|${project.settings.frequencyHz}|${project.definitions?.size ?? 0}|${extLibRevKey}|${boundarySig}|${signalBoundarySig}|${scopeSig}|${visitedSig}`;
          let modDeltaMap = externalSubmoduleDeltaCache.get(subMod);
          const cachedDelta = modDeltaMap?.get(deltaKey);
          if (cachedDelta) {
            for (const [bId, b] of cachedDelta.addedBuses) {
              if (!buses.has(bId)) {
                buses.set(bId, { ...b, connectedBranchIds: [...b.connectedBranchIds] });
              }
            }
            for (const [bId, brIds] of cachedDelta.parentBusAttachments) {
              const targetBus = buses.get(bId);
              if (targetBus) targetBus.connectedBranchIds.push(...brIds);
            }
            if (cachedDelta.branches.length > 0) branches.push(...cachedDelta.branches);
            if (cachedDelta.transformers.length > 0) transformers.push(...cachedDelta.transformers);
            if (cachedDelta.transmissionLines.length > 0) transmissionLines.push(...cachedDelta.transmissionLines);
            if (cachedDelta.fmuInstances.length > 0) fmuInstances.push(...cachedDelta.fmuInstances);
            if (cachedDelta.sources.length > 0) sources.push(...cachedDelta.sources);
            if (cachedDelta.currentSources.length > 0) currentSources.push(...cachedDelta.currentSources);
            if (cachedDelta.faults.length > 0) faults.push(...cachedDelta.faults);
            if (cachedDelta.surgeArresters.length > 0) surgeArresters.push(...cachedDelta.surgeArresters);
            if (cachedDelta.synchronousMachines.length > 0)
              synchronousMachines.push(...cachedDelta.synchronousMachines);
            if (cachedDelta.inductionMachines.length > 0) inductionMachines.push(...cachedDelta.inductionMachines);
            if (cachedDelta.converterBridges.length > 0) converterBridges.push(...cachedDelta.converterBridges);
            if (cachedDelta.protectionRelays.length > 0) protectionRelays.push(...cachedDelta.protectionRelays);
            if (cachedDelta.controlBlocks.length > 0) controlBlocks.push(...cachedDelta.controlBlocks);
            if (cachedDelta.vectorBlocks.length > 0) vectorBlocks.push(...cachedDelta.vectorBlocks);
            if (cachedDelta.customFortranBlocks.length > 0)
              customFortranBlocks.push(...cachedDelta.customFortranBlocks);
            if (cachedDelta.pgbChannels.length > 0) pgbChannels.push(...cachedDelta.pgbChannels);
            if (cachedDelta.graphFrames.length > 0) graphFrames.push(...cachedDelta.graphFrames);
            if (cachedDelta.voltageDependentLoads.length > 0) {
              voltageDependentLoads.push(...cachedDelta.voltageDependentLoads);
            }
            if (cachedDelta.assumptions.length > 0) assumptions.push(...cachedDelta.assumptions);
            continue;
          }

          const preExistingBusLens = new Map<string, number>();
          for (const [bId, b] of buses) preExistingBusLens.set(bId, b.connectedBranchIds.length);
          const preBr = branches.length;
          const preTr = transformers.length;
          const preTl = transmissionLines.length;
          const preFmu = fmuInstances.length;
          const preSrc = sources.length;
          const preCs = currentSources.length;
          const preFlt = faults.length;
          const preArr = surgeArresters.length;
          const preSm = synchronousMachines.length;
          const preIm = inductionMachines.length;
          const preCb = converterBridges.length;
          const prePr = protectionRelays.length;
          const preCtrl = controlBlocks.length;
          const preVec = vectorBlocks.length;
          const preFort = customFortranBlocks.length;
          const prePgb = pgbChannels.length;
          const preGf = graphFrames.length;
          const preVdl = voltageDependentLoads.length;
          const preAsm = assumptions.length;

          processModule(subMod, qInstName, subBoundaryMap, nextVisited, childScope, subSignalBoundaryMap);

          const addedBuses: Array<[string, EmtBus]> = [];
          const parentBusAttachments: Array<[string, string[]]> = [];
          for (const [bId, b] of buses) {
            const prevLen = preExistingBusLens.get(bId);
            if (prevLen === undefined) {
              addedBuses.push([bId, { ...b, connectedBranchIds: [...b.connectedBranchIds] }]);
            } else if (b.connectedBranchIds.length > prevLen) {
              parentBusAttachments.push([bId, b.connectedBranchIds.slice(prevLen)]);
            }
          }
          const delta: CachedSubmoduleDelta = {
            addedBuses,
            parentBusAttachments,
            branches: branches.slice(preBr),
            transformers: transformers.slice(preTr),
            transmissionLines: transmissionLines.slice(preTl),
            fmuInstances: fmuInstances.slice(preFmu),
            sources: sources.slice(preSrc),
            currentSources: currentSources.slice(preCs),
            faults: faults.slice(preFlt),
            surgeArresters: surgeArresters.slice(preArr),
            synchronousMachines: synchronousMachines.slice(preSm),
            inductionMachines: inductionMachines.slice(preIm),
            converterBridges: converterBridges.slice(preCb),
            protectionRelays: protectionRelays.slice(prePr),
            controlBlocks: controlBlocks.slice(preCtrl),
            vectorBlocks: vectorBlocks.slice(preVec),
            customFortranBlocks: customFortranBlocks.slice(preFort),
            pgbChannels: pgbChannels.slice(prePgb),
            graphFrames: graphFrames.slice(preGf),
            voltageDependentLoads: voltageDependentLoads.slice(preVdl),
            assumptions: assumptions.slice(preAsm),
          };
          if (!modDeltaMap) {
            modDeltaMap = new Map();
            externalSubmoduleDeltaCache.set(subMod, modDeltaMap);
          }
          if (modDeltaMap.size >= 64) {
            const oldest = modDeltaMap.keys().next().value;
            if (oldest !== undefined) modDeltaMap.delete(oldest);
          }
          modDeltaMap.set(deltaKey, delta);
          continue;
        }

        processModule(subMod, qInstName, subBoundaryMap, nextVisited, childScope, subSignalBoundaryMap);
        continue;
      }

      if (defn.endsWith(":import")) {
        const impName = String(cmp.parameters["Name"] ?? cmp.instanceName ?? "").trim();
        const boundSig = signalBoundaryOverrides.get(impName) ?? signalBoundaryOverrides.get(impName.toLowerCase());
        if (!boundSig) {
          const scopedVal =
            scope.get(impName) ?? scope.get(`$${impName}`) ?? evalParamExpr(p["Value"] ?? p["Default"], scope);
          if (scopedVal !== undefined && Number.isFinite(scopedVal)) {
            controlBlocks.push({
              id: qInstName,
              componentId: cmp.id,
              kind: "const",
              inputs: [],
              params: { value: scopedVal },
            });
          }
        }
        continue;
      }

      if (defn.includes("xfmr") || defn.includes("transformer")) {
        const p1 = cmp.ports[0]?.id;
        const p2 = cmp.ports[1]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_P`, qCmpId);
        const bus2 = getOrCreateBus(p2, `${cmp.instanceName}_S`, qCmpId);

        const mva = paramInUnit(cmp.parameters, ["Tmva", "MVA", "mva"], "MVA") ?? 100.0;
        const v1 = paramInUnit(cmp.parameters, ["V1", "v1", "Vpri", "V1LL"], "kV") ?? 16.5;
        const v2 = paramInUnit(cmp.parameters, ["V2", "v2", "Vsec", "V2LL"], "kV") ?? 230.0;
        const x = parseFloat(String(p["X"] ?? p["x"] ?? p["Xl"] ?? p["leakage"] ?? "0.08"));

        const connRaw = String(p["Connection"] ?? p["connection"] ?? p["winding"] ?? p["vector_group"] ?? "").trim();
        let windingConnection: "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D" = "Yg-Yg";
        if (connRaw === "Yg-D" || connRaw === "Y-D" || connRaw.toLowerCase().startsWith("ynd")) {
          windingConnection = "Yg-D";
        } else if (connRaw === "D-Yg" || connRaw === "D-Y" || connRaw.toLowerCase().startsWith("dyn")) {
          windingConnection = "D-Yg";
        } else if (connRaw === "D-D" || connRaw.toLowerCase().startsWith("dd")) {
          windingConnection = "D-D";
        } else if (p["YD1"] !== undefined || p["YD2"] !== undefined) {
          const yd1 = String(p["YD1"] ?? "0").toLowerCase();
          const yd2 = String(p["YD2"] ?? "0").toLowerCase();
          const isD1 = yd1 === "1" || yd1.startsWith("d");
          const isD2 = yd2 === "1" || yd2.startsWith("d");
          windingConnection = isD1 && isD2 ? "D-D" : isD1 ? "D-Yg" : isD2 ? "Yg-D" : "Yg-Yg";
        }

        // Saturation & Hysteresis Core Modeling
        const satExplicit = p["Saturation"] ?? p["saturation"] ?? p["Sat"] ?? p["sat"];
        const satExplicitOff =
          satExplicit !== undefined &&
          (String(satExplicit).trim() === "0" || String(satExplicit).trim().toLowerCase() === "false");
        const satRaw = String(satExplicit ?? p["Enab"] ?? "0").trim();
        const isSaturable =
          satRaw === "1" ||
          satRaw.toLowerCase() === "true" ||
          defn.includes("sat") ||
          (!satExplicitOff &&
            (p["Hysteresis"] !== undefined ||
              p["hysteresis"] !== undefined ||
              p["CoreModel"] !== undefined ||
              p["core_model"] !== undefined));

        let coreModel: "PIECEWISE_LINEAR" | "JILES_ATHERTON" | undefined = undefined;
        let lUnsatH: number | undefined = undefined;
        let lSatH: number | undefined = undefined;
        let kneeFluxWb: number | undefined = undefined;
        let remanentFluxWb: number | undefined = undefined;
        let jaParams: EmtTransformer["jaParams"] = undefined;

        if (isSaturable) {
          const cmRaw = String(
            p["CoreModel"] ?? p["core_model"] ?? p["Hysteresis"] ?? p["hysteresis"] ?? p["Hys"] ?? "",
          )
            .trim()
            .toLowerCase();
          coreModel =
            cmRaw === "ja" || cmRaw.includes("jiles") || cmRaw === "1" || cmRaw === "true"
              ? "JILES_ATHERTON"
              : "PIECEWISE_LINEAR";

          const lUnsat = parseFloat(String(p["L_unsat"] ?? p["Lunsat"] ?? p["lUnsatH"] ?? "500.0"));
          const lSat = parseFloat(String(p["L_sat"] ?? p["Lsat"] ?? p["lSatH"] ?? "10.0"));
          const knee = parseFloat(String(p["knee_flux"] ?? p["kneeFlux"] ?? p["Vknee"] ?? "800.0"));
          const rem = parseFloat(String(p["remanence"] ?? p["Remanence"] ?? p["remanentFlux"] ?? p["Br"] ?? "0.0"));

          lUnsatH = isNaN(lUnsat) ? 500.0 : lUnsat;
          lSatH = isNaN(lSat) ? 10.0 : lSat;
          kneeFluxWb = isNaN(knee) ? 800.0 : knee;
          remanentFluxWb = isNaN(rem) ? 0.0 : rem;

          if (coreModel === "JILES_ATHERTON") {
            const ms = parseFloat(String(p["Ms"] ?? p["ms"] ?? "1.6e6"));
            const a = parseFloat(String(p["a"] ?? p["A"] ?? "1100.0"));
            const alpha = parseFloat(String(p["alpha"] ?? p["Alpha"] ?? "1.6e-3"));
            const k = parseFloat(String(p["k"] ?? p["K"] ?? "400.0"));
            const c = parseFloat(String(p["c"] ?? p["C"] ?? "0.2"));
            const area = parseFloat(String(p["coreAreaM2"] ?? p["core_area"] ?? p["Area"] ?? "0.5"));
            const length = parseFloat(String(p["magneticLengthM"] ?? p["mag_len"] ?? p["Length"] ?? "3.0"));
            const turns = parseFloat(String(p["primaryTurns"] ?? p["turns"] ?? p["N1"] ?? "500"));

            jaParams = {
              ms: isNaN(ms) ? 1.6e6 : ms,
              a: isNaN(a) ? 1100.0 : a,
              alpha: isNaN(alpha) ? 1.6e-3 : alpha,
              k: isNaN(k) ? 400.0 : k,
              c: isNaN(c) ? 0.2 : c,
              coreAreaM2: isNaN(area) ? 0.5 : area,
              magneticLengthM: isNaN(length) ? 3.0 : length,
              primaryTurns: isNaN(turns) ? 500 : Math.round(turns),
            };
          }
        }

        const xfmr: EmtTransformer = {
          id: qCmpId,
          fromBus: bus1,
          toBus: bus2,
          mvaRating: isNaN(mva) ? 100.0 : mva,
          primaryKv: isNaN(v1) ? 16.5 : v1,
          secondaryKv: isNaN(v2) ? 230.0 : v2,
          leakageReactancePu: isNaN(x) ? 0.08 : x,
          windingConnection,
          ...(isSaturable ? { saturation: true, coreModel, lUnsatH, lSatH, kneeFluxWb, remanentFluxWb, jaParams } : {}),
        };
        transformers.push(xfmr);

        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
        buses.get(bus2)?.connectedBranchIds.push(qCmpId);
      } else if (
        defn.includes("tline") ||
        defn.includes("cable") ||
        lowerClean === "line" ||
        defn.endsWith(":line") ||
        lowerClean.endsWith("_line") ||
        lowerClean.startsWith("line_")
      ) {
        const p1 = cmp.ports[0]?.id;
        const p2 = cmp.ports[1]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_From`, qCmpId);
        const bus2 = getOrCreateBus(p2, `${cmp.instanceName}_To`, qCmpId);

        const isCable = defn.includes("cable");
        const len = parseFloat(String(p["length"] ?? p["Length"] ?? p["Len"] ?? ""));
        const coreRadiusM = parseFloat(String(p["core_radius"] ?? p["r_core"] ?? p["r1"] ?? "0.020"));
        const insRadiusM = parseFloat(String(p["insulation_radius"] ?? p["r_ins"] ?? p["r2"] ?? "0.045"));
        const epsR = parseFloat(String(p["eps_r"] ?? p["insulation_eps_r"] ?? "2.3"));
        const depthM = parseFloat(String(p["depth"] ?? p["burial_depth"] ?? "1.2"));
        const rhoSoil = parseFloat(String(p["rho_soil"] ?? p["soil_resistivity"] ?? "100.0"));

        // Overhead tower geometry parameters (Carson / Deri-Semlyen LCP)
        const towerHeightRaw = parseFloat(
          String(p["tower_height"] ?? p["conductor_height"] ?? p["height"] ?? p["H_tower"] ?? ""),
        );
        const phaseSpacingRaw = parseFloat(String(p["phase_spacing"] ?? p["spacing"] ?? p["D_ab"] ?? ""));
        const condRadiusRaw = parseFloat(String(p["conductor_radius"] ?? p["r_cond"] ?? ""));
        const bundleCountRaw = parseInt(String(p["bundle_count"] ?? p["N_bundle"] ?? "1"), 10);
        const bundleSpacingRaw = parseFloat(String(p["bundle_spacing"] ?? p["d_bundle"] ?? "0.45"));
        const hasTowerGeometry = !isCable && (!isNaN(towerHeightRaw) || !isNaN(phaseSpacingRaw));

        const r1 = !isNaN(coreRadiusM) && coreRadiusM > 0 ? coreRadiusM : 0.02;
        const r2 = !isNaN(insRadiusM) && insRadiusM > r1 ? insRadiusM : Math.max(r1 * 2.0, 0.045);
        const er = !isNaN(epsR) && epsR >= 1.0 ? epsR : 2.3;

        const defaultCableR = (1.724e-8 / (Math.PI * r1 * r1)) * 1000.0 * 1.15;
        const defaultCableL = ((4 * Math.PI * 1e-7) / (2 * Math.PI)) * Math.log(r2 / r1) * 1000.0;
        const defaultCableC = ((2 * Math.PI * 8.854187817e-12 * er) / Math.log(r2 / r1)) * 1000.0;

        let defaultOverheadR = 0.03;
        let defaultOverheadL = 0.001;
        let defaultOverheadC = 1.1e-8;
        let defCableR = defaultCableR;
        let defCableL = defaultCableL;
        let defCableC = defaultCableC;
        let computedR0: number | undefined;
        let computedL0: number | undefined;
        let computedC0: number | undefined;
        let computedPoles: number[] | undefined;
        let computedResidues: number[] | undefined;
        let computedD0: number | undefined;
        let defLengthKm: number | undefined;
        let defModelKind: string | undefined;

        const lookupKeys = [
          String(p["TLineName"] ?? "").trim(),
          String(p["CableName"] ?? "").trim(),
          String(p["Definition"] ?? "").trim(),
          String(p["Name"] ?? "").trim(),
          cmp.instanceName ?? "",
          cleanDefn,
        ].filter(Boolean);
        let matchedGeomDef: PscxTLineDefn | PscxCableDefn | undefined;
        for (const k of lookupKeys) {
          const hit = isCable
            ? project.cableDefinitions?.get(k)
            : (project.tlineDefinitions?.get(k) ?? project.cableDefinitions?.get(k));
          if (hit) {
            matchedGeomDef = hit;
            break;
          }
        }
        if (matchedGeomDef && !fastLint) {
          const freqHz = project.settings.frequencyHz || matchedGeomDef.frequencyHz || 60.0;
          const omega = 2.0 * Math.PI * freqHz;
          const lengthKmEff = !isNaN(len) && len > 0 ? len : matchedGeomDef.lengthKm;
          defLengthKm = lengthKmEff;
          defModelKind = matchedGeomDef.modelKind;
          const lcpRes = solveTLineOrCableDefn(matchedGeomDef, {
            lengthKm: lengthKmEff,
            frequencyHz: freqHz,
            numPoles: 6,
          });
          if (matchedGeomDef.kind === "cable") {
            defCableR = lcpRes.r1OhmPerKm;
            defCableL = lcpRes.x1OhmPerKm / omega;
            defCableC = (lcpRes.b1MicroSiemensPerKm * 1e-6) / omega;
          } else {
            defaultOverheadR = lcpRes.r1OhmPerKm;
            defaultOverheadL = lcpRes.x1OhmPerKm / omega;
            defaultOverheadC = (lcpRes.b1MicroSiemensPerKm * 1e-6) / omega;
          }
          computedR0 = lcpRes.r0OhmPerKm;
          computedL0 = lcpRes.x0OhmPerKm / omega;
          computedC0 = (lcpRes.b0MicroSiemensPerKm * 1e-6) / omega;
          computedPoles = lcpRes.rationalFit.poles;
          computedResidues = lcpRes.rationalFit.residues;
          computedD0 = lcpRes.rationalFit.d0;
        }

        const hTower = !isNaN(towerHeightRaw) && towerHeightRaw > 1.0 ? towerHeightRaw : 22.0;
        const dSpace = !isNaN(phaseSpacingRaw) && phaseSpacingRaw > 0.2 ? phaseSpacingRaw : 8.0;
        const rCond = !isNaN(condRadiusRaw) && condRadiusRaw > 0.001 ? condRadiusRaw : 0.015;
        const nBundle = !isNaN(bundleCountRaw) && bundleCountRaw >= 1 ? Math.min(4, bundleCountRaw) : 1;
        const dBundle = !isNaN(bundleSpacingRaw) && bundleSpacingRaw > 0.05 ? bundleSpacingRaw : 0.45;
        const rhoGnd = !isNaN(rhoSoil) && rhoSoil > 0 ? rhoSoil : 100.0;

        if (hasTowerGeometry) {
          // Bundle equivalent GMR and electrostatic radius
          const rGmrSub = 0.7788 * rCond;
          const rEqCap =
            nBundle === 1
              ? rCond
              : nBundle === 2
                ? Math.sqrt(rCond * dBundle)
                : nBundle === 3
                  ? Math.cbrt(rCond * dBundle * dBundle)
                  : Math.pow(Math.SQRT2 * rCond * dBundle * dBundle * dBundle, 0.25);
          const gmrBundle =
            nBundle === 1
              ? rGmrSub
              : nBundle === 2
                ? Math.sqrt(rGmrSub * dBundle)
                : nBundle === 3
                  ? Math.cbrt(rGmrSub * dBundle * dBundle)
                  : Math.pow(Math.SQRT2 * rGmrSub * dBundle * dBundle * dBundle, 0.25);

          const freqHz = project.settings.frequencyHz || 60.0;
          const omega = 2.0 * Math.PI * freqHz;
          const mu0 = 4.0 * Math.PI * 1e-7;
          const eps0 = 8.854187817e-12;
          // Geometric Mean Distance (GMD) for horizontal 3-phase configuration: (D * D * 2D)^(1/3) = 2^(1/3) * D
          const gmd = Math.cbrt(2.0) * dSpace;
          // Deri-Semlyen complex ground return depth p = 1 / sqrt(j * omega * mu0 / rho)
          const pMag = Math.sqrt(rhoGnd / (omega * mu0));
          const rDcPerKm = (2.82e-8 / (Math.PI * rCond * rCond * nBundle)) * 1000.0;
          // Carson earth return resistance at fundamental frequency: R_earth ≈ pi * f * 1e-4 Ohm/km
          const rEarthPerKm = Math.PI * freqHz * 1e-4 * 3.0;
          defaultOverheadR = rDcPerKm * 1.05;
          defaultOverheadL = (mu0 / (2.0 * Math.PI)) * Math.log(gmd / gmrBundle) * 1000.0;
          defaultOverheadC = ((2.0 * Math.PI * eps0) / Math.log(gmd / rEqCap)) * 1000.0;

          const dImg0 = Math.hypot(2.0 * hTower + Math.SQRT2 * pMag, Math.SQRT2 * pMag);
          const gmd0 = Math.cbrt(gmrBundle * gmd * gmd);
          computedR0 = defaultOverheadR + rEarthPerKm;
          computedL0 = (mu0 / (2.0 * Math.PI)) * Math.log((dImg0 * dImg0 * dImg0) / (gmd0 * gmd0 * gmd0)) * 1000.0;
          const pSelf = Math.log((2.0 * hTower) / rEqCap);
          const pMut = Math.log(Math.hypot(gmd, 2.0 * hTower) / gmd);
          computedC0 = ((2.0 * Math.PI * eps0) / (pSelf + 2.0 * pMut)) * 1000.0;
          const lengthKmLine = isNaN(len) ? 50.0 : len;
          if (!fastLint) {
            const rDcConductor = (2.82e-8 / (Math.PI * rCond * rCond * nBundle)) * 1000.0;
            const lcpResult = LineConstantsSolver.solveTower(
              {
                name: qCmpId,
                earthResistivityOhmMeter: rhoGnd,
                conductors: [
                  {
                    id: "A",
                    xMeters: -dSpace,
                    yMeters: hTower,
                    radiusMeters: rCond,
                    rDcOhmPerKm: rDcConductor,
                    subConductorCount: nBundle,
                    bundleSpacingMeters: dBundle,
                    phase: "A",
                  },
                  {
                    id: "B",
                    xMeters: 0,
                    yMeters: hTower,
                    radiusMeters: rCond,
                    rDcOhmPerKm: rDcConductor,
                    subConductorCount: nBundle,
                    bundleSpacingMeters: dBundle,
                    phase: "B",
                  },
                  {
                    id: "C",
                    xMeters: dSpace,
                    yMeters: hTower,
                    radiusMeters: rCond,
                    rDcOhmPerKm: rDcConductor,
                    subConductorCount: nBundle,
                    bundleSpacingMeters: dBundle,
                    phase: "C",
                  },
                ],
              },
              { lengthKm: lengthKmLine, numPoles: 4 },
            );
            computedPoles = lcpResult.rationalFit.poles;
            computedResidues = lcpResult.rationalFit.residues;
            computedD0 = lcpResult.rationalFit.d0;
          }
        }

        if (p["poles"] !== undefined && p["residues"] !== undefined) {
          const parseList = (raw: string | number | undefined): number[] =>
            String(raw ?? "")
              .split(/[\s,;]+/)
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n));
          const expPoles = parseList(p["poles"]);
          const expRes = parseList(p["residues"]);
          if (expPoles.length > 0 && expPoles.length === expRes.length) {
            computedPoles = expPoles;
            computedResidues = expRes;
            const d0Num = parseFloat(String(p["d0"] ?? "0"));
            if (!isNaN(d0Num)) computedD0 = d0Num;
          }
        }

        const r = parseFloat(String(p["R"] ?? p["r"] ?? p["r_per_km"] ?? (isCable ? defCableR : defaultOverheadR)));
        const l = parseFloat(String(p["L"] ?? p["l"] ?? p["l_per_km"] ?? (isCable ? defCableL : defaultOverheadL)));
        const c = parseFloat(String(p["C"] ?? p["c"] ?? p["c_per_km"] ?? (isCable ? defCableC : defaultOverheadC)));
        const r0Raw = parseFloat(String(p["R0"] ?? p["r0"] ?? p["r0_per_km"] ?? ""));
        const l0Raw = parseFloat(String(p["L0"] ?? p["l0"] ?? p["l0_per_km"] ?? ""));
        const c0Raw = parseFloat(String(p["C0"] ?? p["c0"] ?? p["c0_per_km"] ?? ""));
        const rawModel = String(
          p["model"] ?? p["modelType"] ?? p["model_type"] ?? defModelKind ?? (hasTowerGeometry ? "fdpm" : "bergeron"),
        ).toLowerCase();
        const modelType =
          rawModel === "ulm" || rawModel === "fd_phase"
            ? "ulm"
            : rawModel === "fdpm" || rawModel === "fd"
              ? "fdpm"
              : rawModel === "pi"
                ? "pi"
                : "bergeron";

        const line: EmtTransmissionLine = {
          id: qCmpId,
          fromBus: bus1,
          toBus: bus2,
          lengthKm: !isNaN(len) && len > 0 ? len : (defLengthKm ?? 50.0),
          rPerKm: isNaN(r) ? (isCable ? defCableR : defaultOverheadR) : r,
          lPerKm: isNaN(l) ? (isCable ? defCableL : defaultOverheadL) : l,
          cPerKm: isNaN(c) ? (isCable ? defCableC : defaultOverheadC) : c,
          r0PerKm: !isNaN(r0Raw) ? r0Raw : computedR0,
          l0PerKm: !isNaN(l0Raw) ? l0Raw : computedL0,
          c0PerKm: !isNaN(c0Raw) ? c0Raw : computedC0,
          modelType,
          isCable: isCable || undefined,
          coreRadiusM: isCable ? r1 : undefined,
          insulationRadiusM: isCable ? r2 : undefined,
          towerHeightM: hasTowerGeometry ? hTower : undefined,
          phaseSpacingM: hasTowerGeometry ? dSpace : undefined,
          conductorRadiusM: hasTowerGeometry ? rCond : undefined,
          bundleCount: hasTowerGeometry ? nBundle : undefined,
          bundleSpacingM: hasTowerGeometry ? dBundle : undefined,
          poles: computedPoles,
          residues: computedResidues,
          d0: computedD0,
          insulationEpsR: isCable ? er : undefined,
          burialDepthM: isCable && !isNaN(depthM) ? depthM : undefined,
          soilResistivityOhmM: (isCable || hasTowerGeometry) && !isNaN(rhoSoil) ? rhoSoil : undefined,
        };
        transmissionLines.push(line);

        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
        buses.get(bus2)?.connectedBranchIds.push(qCmpId);
      } else if (lowerClean === "arrester" || lowerClean === "mov" || defn.includes("arrester")) {
        const p1 = cmp.ports[0]?.id;
        const p2 = cmp.ports[1]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_Bus`, qCmpId);
        const bus2 = cmp.ports.length > 1 ? getOrCreateBus(p2, `${cmp.instanceName}_Gnd`, qCmpId) : "0";
        const vRefKv = paramInUnit(cmp.parameters, ["Vref", "vref", "V_ref", "V"], "kV") ?? 180.0;
        surgeArresters.push({
          id: qCmpId,
          fromBus: bus1,
          toBus: bus2,
          vRefKv: isNaN(vRefKv) ? 180.0 : vRefKv,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (lowerClean === "sync_machine" || defn.includes("sync_machine") || defn.includes("sync_gen")) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_Term`, qCmpId);
        const mva = paramInUnit(cmp.parameters, ["MVA", "mva"], "MVA") ?? 250.0;
        const kv = paramInUnit(cmp.parameters, ["V", "v", "Vbase"], "kV") ?? 16.5;
        const freq = parseFloat(String(p["freq"] ?? p["f"] ?? project.settings.frequencyHz));
        const xd = parseFloat(String(p["Xd"] ?? p["xd"] ?? "1.8"));
        const xq = parseFloat(String(p["Xq"] ?? p["xq"] ?? "1.7"));
        const xdPrime = parseFloat(String(p["Xd_p"] ?? p["xdPrime"] ?? "0.3"));
        const xqPrime = parseFloat(String(p["Xq_p"] ?? p["xqPrime"] ?? "0.55"));
        const xdSub = parseFloat(String(p["Xd_pp"] ?? p["Xd_sub"] ?? p["xdSub"] ?? "0.2"));
        const xqSub = parseFloat(String(p["Xq_pp"] ?? p["Xq_sub"] ?? p["xqSub"] ?? "0.25"));
        const h = parseFloat(String(p["H"] ?? p["h"] ?? "3.5"));
        const d = parseFloat(String(p["D"] ?? p["d"] ?? "2.0"));
        const pm = parseFloat(String(p["Pm"] ?? p["pm"] ?? "0.8"));
        const ef = parseFloat(String(p["Ef"] ?? p["ef"] ?? "1.2"));

        synchronousMachines.push({
          id: qCmpId,
          bus: bus1,
          ratedMva: isNaN(mva) ? 250.0 : mva,
          ratedKvLL: isNaN(kv) ? 16.5 : kv,
          frequencyHz: isNaN(freq) ? project.settings.frequencyHz : freq,
          xd: isNaN(xd) ? undefined : xd,
          xq: isNaN(xq) ? undefined : xq,
          xdPrime: isNaN(xdPrime) ? undefined : xdPrime,
          xqPrime: isNaN(xqPrime) ? undefined : xqPrime,
          xdSub: isNaN(xdSub) ? undefined : xdSub,
          xqSub: isNaN(xqSub) ? undefined : xqSub,
          hInertiaSec: isNaN(h) ? undefined : h,
          dampingPu: isNaN(d) ? undefined : d,
          mechanicalPowerPu: isNaN(pm) ? undefined : pm,
          fieldVoltagePu: isNaN(ef) ? undefined : ef,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (
        lowerClean === "ind_machine" ||
        lowerClean === "induction_machine" ||
        lowerClean === "dfig" ||
        lowerClean === "wound_rotor" ||
        defn.includes("ind_machine") ||
        defn.includes("induction_machine") ||
        defn.includes("dfig") ||
        defn.includes("wound_rotor")
      ) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_Term`, qCmpId);
        const mva = paramInUnit(cmp.parameters, ["Pbase", "MVA", "mva"], "MVA") ?? 10.0;
        const kv = paramInUnit(cmp.parameters, ["Vbase", "V", "v"], "kV") ?? 13.8;
        const freq = parseFloat(String(p["freq"] ?? p["f"] ?? project.settings.frequencyHz));
        const typeRaw = String(
          p["machine_type"] ?? p["type"] ?? (defn.includes("dfig") ? "dfig" : "squirrel_cage"),
        ).toLowerCase();
        const machineType: "squirrel_cage" | "dfig" = typeRaw === "dfig" ? "dfig" : "squirrel_cage";
        const rs = parseFloat(String(p["R1"] ?? p["Rs"] ?? p["rs"] ?? "0.015"));
        const xs = parseFloat(String(p["Xa"] ?? p["Xs"] ?? p["xs"] ?? "0.10"));
        const xm = parseFloat(String(p["Xmd"] ?? p["Xm"] ?? p["xm"] ?? "3.50"));
        const rr = parseFloat(String(p["R2"] ?? p["Rr"] ?? p["rr"] ?? "0.015"));
        const xr = parseFloat(String(p["Xkd1"] ?? p["Xr"] ?? p["xr"] ?? "0.10"));
        const h = parseFloat(String(p["J"] ?? p["H"] ?? p["h"] ?? "1.5"));
        const d = parseFloat(String(p["D"] ?? p["d"] ?? "0.2"));
        const tm = parseFloat(String(p["Tm"] ?? p["tm"] ?? p["T_load"] ?? (machineType === "dfig" ? "-0.6" : "0.6")));
        const slip0 = parseFloat(
          String(p["s0"] ?? p["slip"] ?? p["initial_slip"] ?? (machineType === "dfig" ? "-0.05" : "0.02")),
        );
        const vdr = parseFloat(String(p["Vdr"] ?? p["vdr"] ?? "0"));
        const vqr = parseFloat(String(p["Vqr"] ?? p["vqr"] ?? "0"));
        const rCb = parseFloat(String(p["R_cb"] ?? p["crowbar_r"] ?? "0.15"));
        const iCb = parseFloat(String(p["I_crowbar"] ?? p["crowbar_threshold"] ?? "2.0"));

        inductionMachines.push({
          id: qCmpId,
          bus: bus1,
          ratedMva: isNaN(mva) ? 10.0 : mva,
          ratedKvLL: isNaN(kv) ? 13.8 : kv,
          frequencyHz: isNaN(freq) ? project.settings.frequencyHz : freq,
          machineType,
          rsPu: isNaN(rs) ? undefined : rs,
          xsPu: isNaN(xs) ? undefined : xs,
          xmPu: isNaN(xm) ? undefined : xm,
          rrPu: isNaN(rr) ? undefined : rr,
          xrPu: isNaN(xr) ? undefined : xr,
          hInertiaSec: isNaN(h) ? undefined : h,
          dampingPu: isNaN(d) ? undefined : d,
          mechanicalTorquePu: isNaN(tm) ? undefined : tm,
          initialSlip: isNaN(slip0) ? undefined : slip0,
          vRotorDPu: isNaN(vdr) ? undefined : vdr,
          vRotorQPu: isNaN(vqr) ? undefined : vqr,
          crowbarResistancePu: isNaN(rCb) ? undefined : rCb,
          crowbarTriggerCurrentPu: isNaN(iCb) ? undefined : iCb,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (
        lowerClean === "tpflt" ||
        lowerClean === "fault" ||
        lowerClean === "fault_sw" ||
        defn.endsWith(":tpflt") ||
        defn.endsWith(":fault") ||
        defn.endsWith(":fault_sw")
      ) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_Bus`, qCmpId);
        const typeStr = String(p["type"] ?? p["fault_type"] ?? p["FaultType"] ?? "3PH").toUpperCase();
        const faultType: EmtFault["faultType"] =
          typeStr === "SLG" || typeStr === "AG"
            ? "SLG"
            : typeStr === "LL" || typeStr === "BC"
              ? "LL"
              : typeStr === "DLG" || typeStr === "BCG"
                ? "DLG"
                : "3PH";
        const startSec = parseFloat(String(p["t_start"] ?? p["TF"] ?? p["start"] ?? "0.1"));
        const durationSec = parseFloat(String(p["duration"] ?? p["DF"] ?? "0.05"));
        const endSecRaw = parseFloat(
          String(
            p["t_end"] ??
              p["end"] ??
              String((isNaN(startSec) ? 0.1 : startSec) + (isNaN(durationSec) ? 0.05 : durationSec)),
          ),
        );
        const rFault = parseFloat(String(p["R"] ?? p["RON"] ?? p["r_fault"] ?? "0.001"));

        faults.push({
          id: qCmpId,
          bus: bus1,
          faultType,
          startSec: isNaN(startSec) ? 0.1 : startSec,
          endSec: isNaN(endSecRaw) ? 0.15 : endSecRaw,
          rFaultOhm: isNaN(rFault) ? 0.001 : rFault,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (
        lowerClean === "vsc_pwm" ||
        lowerClean === "lcc_6pulse" ||
        lowerClean === "mmc_thevenin" ||
        lowerClean === "mmc_valve_gpu" ||
        lowerClean === "mmc" ||
        defn.includes("vsc_pwm") ||
        defn.includes("lcc_6pulse") ||
        defn.includes("mmc")
      ) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_AC`, qCmpId);
        const isGpuValve =
          lowerClean === "mmc_valve_gpu" ||
          defn.includes("mmc_valve") ||
          String(p["topology"] ?? p["kind"] ?? "").toLowerCase() === "mmc_valve_gpu";
        const kind: "vsc_pwm" | "lcc_6pulse" | "mmc_thevenin" | "mmc_valve_gpu" = isGpuValve
          ? "mmc_valve_gpu"
          : defn.includes("mmc")
            ? "mmc_thevenin"
            : defn.includes("lcc")
              ? "lcc_6pulse"
              : "vsc_pwm";
        const mva = paramInUnit(cmp.parameters, ["MVA", "mva"], "MVA") ?? 100.0;
        const kv = paramInUnit(cmp.parameters, ["V", "v", "Vac"], "kV") ?? 230.0;
        const vdc = paramInUnit(cmp.parameters, ["Vdc", "vdc"], "kV") ?? 400.0;
        const fc = parseFloat(String(p["f_carrier"] ?? p["fc"] ?? "1980.0"));
        const alpha = parseFloat(String(p["alpha_deg"] ?? p["alpha"] ?? "15.0"));
        const nSm = parseInt(
          String(p["N_sm"] ?? p["N_SM"] ?? p["num_submodules"] ?? p["numSubmodulesPerArm"] ?? "32"),
          10,
        );
        const cSmRaw = parseFloat(String(p["C_sm"] ?? p["C_SM"] ?? p["submoduleCapacitanceF"] ?? "0.01"));
        const cSm = !isNaN(cSmRaw) && cSmRaw > 1.0 ? cSmRaw * 1e-6 : cSmRaw;
        const lArm = parseFloat(String(p["L_arm"] ?? p["L_ARM"] ?? p["armInductanceH"] ?? "0.01"));
        const isMmc = kind === "mmc_thevenin" || kind === "mmc_valve_gpu";

        converterBridges.push({
          id: qCmpId,
          acBus: bus1,
          kind,
          ratedMva: isNaN(mva) ? 100.0 : mva,
          ratedKvLL: isNaN(kv) ? 230.0 : kv,
          vDcNominalKv: isNaN(vdc) ? undefined : vdc,
          carrierFreqHz: isNaN(fc) ? undefined : fc,
          firingAngleDeg: isNaN(alpha) ? undefined : alpha,
          numSubmodulesPerArm: isMmc && !isNaN(nSm) ? nSm : undefined,
          submoduleCapacitanceF: isMmc && !isNaN(cSm) ? cSm : undefined,
          armInductanceH: isMmc && !isNaN(lArm) ? lArm : undefined,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (
        lowerClean.includes("relay") ||
        lowerClean.startsWith("ansi_") ||
        defn.includes("distance_relay") ||
        defn.includes("mho_relay") ||
        defn.includes("diff_relay") ||
        defn.includes("oc_relay") ||
        defn.includes("freq_relay")
      ) {
        const p1 = cmp.ports[0]?.id;
        const bus1 =
          p["Bus"] || p["bus"] ? String(p["Bus"] ?? p["bus"]) : getOrCreateBus(p1, `${cmp.instanceName}_Bus`, qCmpId);
        const rawCode = String(
          p["ansi"] ??
            p["ansi_code"] ??
            (defn.includes("87") || defn.includes("diff")
              ? "87T"
              : defn.includes("51") || defn.includes("oc")
                ? "51"
                : defn.includes("50")
                  ? "50"
                  : defn.includes("67")
                    ? "67"
                    : defn.includes("81r") || defn.includes("rocof")
                      ? "81R"
                      : defn.includes("81") || defn.includes("freq")
                        ? "81U"
                        : defn.includes("27")
                          ? "27"
                          : defn.includes("59")
                            ? "59"
                            : "21"),
        ).toUpperCase() as EmtProtectionRelay["ansiCode"];

        const z1 = parseFloat(String(p["Z1"] ?? p["zone1_reach"] ?? "10.0"));
        const z2 = parseFloat(String(p["Z2"] ?? p["zone2_reach"] ?? "15.0"));
        const z3 = parseFloat(String(p["Z3"] ?? p["zone3_reach"] ?? "22.0"));
        const lineAng = parseFloat(String(p["line_angle"] ?? p["theta_line"] ?? "75.0"));
        const pickupA = parseFloat(String(p["I_pickup"] ?? p["pickup_current"] ?? "400.0"));
        const tds = parseFloat(String(p["TDS"] ?? p["time_dial"] ?? "1.0"));
        const slope1 = parseFloat(String(p["slope1"] ?? "25.0"));
        const slope2 = parseFloat(String(p["slope2"] ?? "50.0"));
        const harm2 = parseFloat(String(p["harmonic_block_2nd"] ?? p["i2_block"] ?? "15.0"));
        const mtaDeg = parseFloat(String(p["MTA"] ?? p["mta"] ?? p["char_angle"] ?? ""));
        const ctKneeFluxVs = parseFloat(String(p["ct_knee_flux"] ?? p["CT_knee_Vs"] ?? p["knee_flux"] ?? ""));
        const ctBurdenOhm = parseFloat(String(p["ct_burden"] ?? p["CT_burden_ohm"] ?? p["burden_ohm"] ?? ""));
        const monBr = p["branch"] ?? p["Branch"];
        const secBr = p["branch2"] ?? p["Branch2"];
        const tripBrk = p["breaker"] ?? p["Breaker"];

        protectionRelays.push({
          id: qCmpId,
          ansiCode: rawCode,
          monitoredBus: bus1,
          monitoredBranch: monBr ? String(monBr) : undefined,
          secondaryBranch: secBr ? String(secBr) : undefined,
          tripBreakerId: tripBrk ? String(tripBrk) : undefined,
          characteristic:
            String(p["characteristic"] ?? "mho").toLowerCase() === "quadrilateral" ? "quadrilateral" : "mho",
          zone1ReachOhm: isNaN(z1) ? undefined : z1,
          zone2ReachOhm: isNaN(z2) ? undefined : z2,
          zone3ReachOhm: isNaN(z3) ? undefined : z3,
          lineAngleDeg: isNaN(lineAng) ? undefined : lineAng,
          pickupCurrentA: isNaN(pickupA) ? undefined : pickupA,
          timeDialSetting: isNaN(tds) ? undefined : tds,
          slope1Percent: isNaN(slope1) ? undefined : slope1,
          slope2Percent: isNaN(slope2) ? undefined : slope2,
          secondHarmonicBlockPercent: isNaN(harm2) ? undefined : harm2,
          mtaDeg: isNaN(mtaDeg) ? undefined : mtaDeg,
          ctKneeFluxVs: isNaN(ctKneeFluxVs) ? undefined : ctKneeFluxVs,
          ctBurdenOhm: isNaN(ctBurdenOhm) ? undefined : ctBurdenOhm,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (
        (lowerClean.includes("fmu") ||
          ((lowerClean.includes("inverter") || lowerClean.includes("ibr")) &&
            cmp.ports.some((pt) => pt.kind !== "signal"))) &&
        !lowerClean.includes("param") &&
        !lowerClean.includes("config") &&
        !lowerClean.includes("ctrl") &&
        !lowerClean.includes("control") &&
        !lowerClean.includes("logic")
      ) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_POI`, qCmpId);
        const fmuPath = String(p["fmu_path"] ?? p["source"] ?? "inverter.fmu");
        const mva = paramInUnit(cmp.parameters, ["MVA", "rated_mva"], "MVA") ?? 100.0;
        const kv = paramInUnit(cmp.parameters, ["V", "rated_kv"], "kV") ?? 0.69;
        const modeStr = String(p["control_mode"] ?? p["controlMode"] ?? "grid_following").toLowerCase();

        const fmu: EmtFmuInstance = {
          id: qCmpId,
          name: qInstName || `FMU_${qCmpId}`,
          busConnection: bus1,
          fmuPath,
          ratedMva: isNaN(mva) ? 100.0 : mva,
          ratedKv: isNaN(kv) ? 0.69 : kv,
          controlMode: modeStr === "grid_forming" ? "grid_forming" : "grid_following",
        };
        fmuInstances.push(fmu);
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (lowerClean === "src_ccin_1" || defn.includes("src_ccin_1")) {
        const elecPort = cmp.ports.find((pt) => pt.kind !== "signal") ?? cmp.ports[0];
        const bus1 = getOrCreateBus(elecPort?.id, `${cmp.instanceName}_Bus`, qCmpId);
        const cntrl = parseInt(String(p["Cntrl"] ?? "0"), 10);
        const vmRaw = paramInUnit(effectiveRawParams, ["Vm"], "kA") ?? 0;
        const freq = parseFloat(String(p["f"] ?? p["freq"] ?? "0"));
        const phaseDeg = parseFloat(String(p["Ph"] ?? p["phase"] ?? "0"));
        const isDc =
          freq === 0 ||
          String(effectiveRawParams["Vm"] ?? p["Vm"] ?? "")
            .toLowerCase()
            .includes("dc");

        let ctrlSourceId: string | undefined;
        if (cntrl === 1) {
          const sigPort = cmp.ports.find((pt) => pt.kind === "signal");
          ctrlSourceId = sigPort ? signalPortSourceMap.get(sigPort.id) : undefined;
          if (!ctrlSourceId) {
            const sigName = String(p["Sig"] ?? p["Signal"] ?? p["Iref"] ?? p["C"] ?? p["Name"] ?? "").trim();
            if (sigName) ctrlSourceId = labelSignalSource.get(sigName);
          }
          if (ctrlSourceId) {
            customFortranBlocks.push({
              id: `${qCmpId}_ccin_drv`,
              name: `${localName(cmp)}_ccin_drv`,
              referencedPorts: ["Ictrl"],
              assignedPorts: ["IA_INJ"],
              inputs: [{ portName: "Ictrl", sourceId: ctrlSourceId }],
              outputs: [{ portName: "IA_INJ", targetId: `${qCmpId}_ccin_ia` }],
              numRealStates: 1,
              numIntStates: 0,
              connectedBus: bus1,
              params: effectiveRawParams,
              step: (ctx) => {
                const iCmdKa =
                  typeof ctx.inputs === "function"
                    ? ctx.inputs("Ictrl")
                    : ctx.inputs instanceof Map
                      ? (ctx.inputs.get("Ictrl") ?? 0)
                      : ((ctx.inputs as Record<string, number> | undefined)?.["Ictrl"] ?? 0);
                const iAmps = iCmdKa * 1000.0;
                if (typeof ctx.outputs === "object" && ctx.outputs !== null) {
                  if (ctx.outputs instanceof Map) ctx.outputs.set("IA_INJ", iAmps);
                  else (ctx.outputs as Record<string, number>)["IA_INJ"] = iAmps;
                }
              },
            });
          }
        }

        const iPeak = cntrl === 1 ? 0.0 : isNaN(vmRaw) ? 0.0 : vmRaw;
        currentSources.push({
          id: qCmpId,
          name: qInstName || `CurrentSource_${qCmpId}`,
          bus: bus1,
          iPeakA: iPeak * 1000.0,
          frequencyHz: isDc ? 0 : freq,
          phaseRad: (phaseDeg * Math.PI) / 180,
          parallelConductance: 0.1, // 10 ohm parallel conductance to ensure passive stability
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (lowerClean === "battery" || defn.includes("battery")) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_Bus`, qCmpId);
        const enomParamRaw = effectiveRawParams["Enom"] ?? effectiveRawParams["Vnom"] ?? effectiveRawParams["V"];
        const enomHasUnit = typeof enomParamRaw === "string" && /\s*\[[^\]]+\]\s*$/.test(enomParamRaw);
        const enomEval = paramInUnit(effectiveRawParams, ["Enom", "Vnom", "V"], "kV");
        const enomKv =
          enomEval !== undefined ? (enomHasUnit ? enomEval : enomEval < 5.0 ? enomEval : enomEval / 1000.0) : 0.4;
        const qAh = parseFloat(String(p["Qrated"] ?? p["CapAh"] ?? "100.0"));
        const socInt = parseFloat(String(p["SOCint"] ?? p["SoC0"] ?? "50.0"));
        const soc = socInt > 1.0 ? socInt / 100.0 : socInt;
        const rLoss = parseFloat(String(p["loss"] ?? p["R0"] ?? "0.005"));
        const mva = (enomKv * qAh) / 1000.0;

        sources.push({
          id: qCmpId,
          name: qInstName || `Battery_${qCmpId}`,
          bus: bus1,
          vPeakKv: isNaN(enomKv) ? 0.4 : enomKv * (0.95 + 0.1 * soc),
          dc: true,
          frequencyHz: 0,
          phaseRad: 0,
          mvaRating: isNaN(mva) || mva <= 0 ? 1.0 : mva,
          rSourceOhm: Math.max(0.001, isNaN(rLoss) ? 0.005 : rLoss),
          rSourceSpecified: true,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (defn.endsWith(":sig_gen") || lowerClean === "sig_gen") {
        const minVal = parseFloat(String(p["Min"] ?? "-1"));
        const maxVal = parseFloat(String(p["Max"] ?? "1"));
        const lo = Number.isFinite(minVal) ? minVal : -1;
        const hi = Number.isFinite(maxVal) ? maxVal : 1;
        const defaultFreq = parseFloat(String(p["F"] ?? p["Freq"] ?? "1000"));
        const fDefault = Number.isFinite(defaultFreq) && defaultFreq > 0 ? defaultFreq : 1000;
        const inPort = cmp.ports.find((pt) => pt.kind === "signal" && pt.name.toLowerCase() !== "out");
        const inSrc = inPort ? signalPortSourceMap.get(inPort.id) : undefined;
        let phase = 0;
        customFortranBlocks.push({
          id: qInstName,
          name: localName(cmp),
          referencedPorts: inSrc ? ["in"] : [],
          assignedPorts: ["out"],
          inputs: inSrc ? [{ portName: "in", sourceId: inSrc }] : [],
          outputs: [{ portName: "out", targetId: qInstName }],
          numRealStates: 1,
          numIntStates: 0,
          params: effectiveRawParams,
          step: (ctx) => {
            const freqIn = inSrc
              ? typeof ctx.inputs === "function"
                ? ctx.inputs("in")
                : ctx.inputs instanceof Map
                  ? (ctx.inputs.get("in") ?? fDefault)
                  : ((ctx.inputs as Record<string, number> | undefined)?.["in"] ?? fDefault)
              : fDefault;
            const fHz = Number.isFinite(freqIn) && freqIn > 0 ? freqIn : fDefault;
            const dt = typeof ctx.dt === "number" && ctx.dt > 0 ? ctx.dt : 50e-6;
            phase = (phase + fHz * dt) % 1.0;
            if (phase < 0) phase += 1.0;
            const tri = phase < 0.5 ? 2.0 * phase : 2.0 * (1.0 - phase);
            const val = lo + (hi - lo) * tri;
            if (ctx.outputs) {
              if (ctx.outputs instanceof Map) ctx.outputs.set("out", val);
              else (ctx.outputs as Record<string, number>)["out"] = val;
            }
          },
        });
      } else if (defn.includes("source") || defn.includes("gen")) {
        const p1 = cmp.ports[0]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_Bus`, qCmpId);
        const vKvEval = paramInUnit(effectiveRawParams, ["V", "v", "Vbase", "kv"], "kV");
        const vKv = vKvEval ?? 16.5;
        const mva = paramInUnit(effectiveRawParams, ["MVA", "mva"], "MVA") ?? 100.0;
        const freq = parseFloat(String(p["freq"] ?? p["f"] ?? project.settings.frequencyHz));
        const phaseDeg = parseFloat(String(p["phase"] ?? p["Ph"] ?? "0"));
        const rSrc = paramInUnit(effectiveRawParams, ["R", "r", "R1s", "r1s", "Rs"], "ohm");
        const lSrc = paramInUnit(effectiveRawParams, ["L", "l", "L1s", "l1s", "Ls"], "H");

        const hasV = p["V"] !== undefined || p["v"] !== undefined || p["Vbase"] !== undefined || p["kv"] !== undefined;
        const vmKv = paramInUnit(effectiveRawParams, ["Vm"], "kV") ?? NaN;
        const useVm = !hasV && !isNaN(vmKv) && vmKv > 0;
        const isSinglePhase = lowerClean === "source_1" || lowerClean === "source1";
        const isDc = (isSinglePhase || defn.endsWith(":source_1")) && p["AC"] !== undefined && Number(p["AC"]) === 0;
        const isPeak = Number(p["Peak"] ?? p["peak"] ?? 0) === 1;
        if (useVm) {
          assumptions.push(`Source '${qInstName}' (${rawDefn}): magnitude taken from Vm=${vmKv} (unit assumed kV).`);
        } else if (!hasV) {
          assumptions.push(`Source '${qInstName}' (${rawDefn}) has no recognised voltage parameter; assumed 16.5 kV.`);
        }
        if (isDc) {
          assumptions.push(
            `Source '${qInstName}' (${rawDefn}): AC=0 modelled as a constant DC voltage of Vm; Type, Cntrl and external control inputs are ignored (unverified).`,
          );
        }
        const enteredKv = useVm ? vmKv : isNaN(vKv) ? 16.5 : vKv;
        const vPeakKv =
          isDc || isPeak ? enteredKv : isSinglePhase ? enteredKv * Math.SQRT2 : (enteredKv * Math.SQRT2) / Math.sqrt(3);

        const src: EmtSource = {
          id: qCmpId,
          name: qInstName || `Source_${qCmpId}`,
          bus: bus1,
          vPeakKv,
          dc: isDc || undefined,
          frequencyHz: isNaN(freq) || freq <= 0 ? project.settings.frequencyHz : freq,
          phaseRad: isNaN(phaseDeg) ? 0 : (phaseDeg * Math.PI) / 180,
          mvaRating: isNaN(mva) || mva <= 0 ? 100.0 : mva,
          rSourceOhm: rSrc !== undefined && !isNaN(rSrc) && rSrc >= 0 ? rSrc : undefined,
          lSourceH: lSrc !== undefined && !isNaN(lSrc) && lSrc > 0 ? lSrc : undefined,
          rSourceSpecified: rSrc !== undefined,
        };
        sources.push(src);
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (defn.endsWith(":fixed_load") || defn.endsWith(":electranix_load")) {
        // Constant-impedance load: balanced wye, parallel R and L per phase from the node to ground,
        // sized at nominal PO/QO, VBO (line-to-line) and FR.
        const num = (k: string): number => parseFloat(String(p[k] ?? ""));
        const poMw = paramInUnit(cmp.parameters, ["PO", "P", "P0"], "MW");
        const qoMvar = paramInUnit(cmp.parameters, ["QO", "Q", "Q0"], "MVAR");
        const vboKv = paramInUnit(cmp.parameters, ["VBO", "V", "V0", "Vbase", "Vnom"], "kV");
        const po = (poMw ?? NaN) * 1e6;
        const qo = (qoMvar ?? NaN) * 1e6;
        const vb = (vboKv ?? NaN) * 1e3;
        const fr = num("FR");
        const f = isNaN(fr) || fr <= 0 ? project.settings.frequencyHz : fr;
        const bus1 = getOrCreateBus(cmp.ports[0]?.id, `${cmp.instanceName}_1`, qCmpId);
        const addLoadBranch = (suffix: string, r: number, l: number): void => {
          const id = `${qCmpId}_${suffix}`;
          branches.push({
            id,
            kind: "rlc",
            fromBus: bus1,
            toBus: "GND",
            resistanceOhm: r,
            inductanceH: l,
            capacitanceF: 0,
          });
          buses.get(bus1)?.connectedBranchIds.push(id);
        };
        const np = isNaN(num("NP")) ? 2 : num("NP");
        const nq = isNaN(num("NQ")) ? 2 : num("NQ");
        const kpf = isNaN(num("KPF")) ? 0 : num("KPF");
        const kqf = isNaN(num("KQF")) ? 0 : num("KQF");
        const hasDynamicDep = np !== 2 || nq !== 2 || kpf !== 0 || kqf !== 0;
        if (hasDynamicDep && !isNaN(po) && !isNaN(vb) && vb > 0) {
          voltageDependentLoads.push({
            id: qCmpId,
            busId: bus1,
            p0Mw: poMw || 0,
            q0Mvar: qoMvar || 0,
            v0KvLL: vboKv ?? NaN,
            np,
            nq,
            kpf,
            kqf,
            f0Hz: f,
          });
        } else {
          if (!isNaN(po) && !isNaN(vb) && po > 0 && vb > 0) addLoadBranch("R", (vb * vb) / po, 0);
          if (!isNaN(qo) && !isNaN(vb) && qo > 0 && vb > 0) addLoadBranch("L", 0, (vb * vb) / qo / (2 * Math.PI * f));
        }
        if (isNaN(po) || isNaN(qo) || isNaN(vb)) {
          assumptions.push(
            `'${qInstName}' (fixed_load): PO/QO/VBO did not evaluate to numbers; missing elements omitted.`,
          );
        }
      } else if (defn.endsWith(":resistive_load") || defn.endsWith(":capacitive_load")) {
        const bus1 = getOrCreateBus(cmp.ports[0]?.id, `${cmp.instanceName}_1`, qCmpId);
        const vKv = paramInUnit(effectiveRawParams, ["V", "VBO", "Vbase", "Vnom"], "kV") ?? 132.0;
        const vVolts = Math.max(1e-3, vKv * 1e3);
        if (defn.endsWith(":resistive_load")) {
          const pMw = paramInUnit(effectiveRawParams, ["P", "PO", "P0"], "MW") ?? 10.0;
          const pWatts = Math.max(1e-3, pMw * 1e6);
          branches.push({
            id: qCmpId,
            kind: "rlc",
            fromBus: bus1,
            toBus: "GND",
            resistanceOhm: (vVolts * vVolts) / pWatts,
            inductanceH: 0,
            capacitanceF: 0,
          });
        } else {
          const qMvar = paramInUnit(effectiveRawParams, ["S", "Q", "QO", "Q0"], "MVAR") ?? 1.0;
          const fHz = paramInUnit(effectiveRawParams, ["F", "FR", "freq"], "Hz") ?? project.settings.frequencyHz;
          const omega = 2 * Math.PI * (fHz > 0 ? fHz : project.settings.frequencyHz);
          const qVar = Math.max(1e-3, qMvar * 1e6);
          branches.push({
            id: qCmpId,
            kind: "rlc",
            fromBus: bus1,
            toBus: "GND",
            resistanceOhm: 0,
            inductanceH: 0,
            capacitanceF: qVar / (omega * vVolts * vVolts),
          });
        }
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
      } else if (defn.endsWith(":short") || lowerClean === "short") {
        const bus1 = getOrCreateBus(cmp.ports[0]?.id, `${cmp.instanceName}_1`, qCmpId);
        const bus2 = cmp.ports.length > 1 ? getOrCreateBus(cmp.ports[1]?.id, `${cmp.instanceName}_2`, qCmpId) : "GND";
        branches.push({
          id: qCmpId,
          kind: "rlc",
          fromBus: bus1,
          toBus: bus2,
          resistanceOhm: 1e-5,
          inductanceH: 0,
          capacitanceF: 0,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
        if (bus2 !== "GND") buses.get(bus2)?.connectedBranchIds.push(qCmpId);
      } else if (
        defn.includes("resistor") ||
        defn.includes("inductor") ||
        defn.includes("capacitor") ||
        defn.includes("rlc")
      ) {
        const p1 = cmp.ports[0]?.id;
        const p2 = cmp.ports[1]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_1`, qCmpId);
        const bus2 = cmp.ports.length > 1 ? getOrCreateBus(p2, `${cmp.instanceName}_2`, qCmpId) : "GND";

        const isVarRlc = lowerClean === "varrlc" || defn.endsWith(":varrlc");
        const rlcMode = isVarRlc ? Math.round(Number(p["RLC"] ?? 6)) : 6;
        const allowR = !isVarRlc || rlcMode === 0 || rlcMode === 3 || rlcMode === 4 || rlcMode === 6;
        const allowL = !isVarRlc || rlcMode === 1 || rlcMode === 3 || rlcMode === 5 || rlcMode === 6;
        const allowC = !isVarRlc || rlcMode === 2 || rlcMode === 4 || rlcMode === 5 || rlcMode === 6;

        const lVal = allowL
          ? (paramInUnit(effectiveRawParams, ["L", "l"], "H") ??
            (defn.includes("inductor") ? paramInUnit(effectiveRawParams, ["Value", "value"], "H") : undefined) ??
            0)
          : 0;
        const cVal = allowC
          ? (paramInUnit(effectiveRawParams, ["C", "c"], "F") ??
            (defn.includes("capacitor") ? paramInUnit(effectiveRawParams, ["Value", "value"], "F") : undefined) ??
            0)
          : 0;
        const l = Number.isFinite(lVal) && lVal > 0 ? lVal : 0;
        const c = Number.isFinite(cVal) && cVal > 0 ? cVal : 0;

        const defaultR = l === 0 && c === 0 ? 0.001 : 0;
        const rVal = allowR
          ? (paramInUnit(effectiveRawParams, ["R", "r"], "ohm") ??
            (defn.includes("resistor") ? paramInUnit(effectiveRawParams, ["Value", "value"], "ohm") : undefined) ??
            defaultR)
          : 0;
        const r = Number.isFinite(rVal) && rVal >= 0 ? rVal : defaultR;

        const branch: EmtBranch = {
          id: qCmpId,
          kind: "rlc",
          fromBus: bus1,
          toBus: bus2,
          resistanceOhm: r,
          inductanceH: l,
          capacitanceF: c,
        };
        branches.push(branch);
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
        if (buses.has(bus2)) buses.get(bus2)?.connectedBranchIds.push(qCmpId);
      } else if (defn.endsWith(":abcdq0")) {
        // Park transform, split into one single-output block per axis/phase. The angle is the
        // `Theta` parameter naming a signal (data label) rather than a wired input.
        const inverse = Number(cmp.parameters["IDir"] ?? 1) === 0;
        const srcOf = (name: string): string | undefined => {
          const pt = cmp.ports.find((x) => x.name === name);
          return pt ? signalPortSourceMap.get(pt.id) : undefined;
        };
        const thetaName = String(cmp.parameters["Theta"] ?? "").trim();
        const thetaBlock = thetaName ? labelSignalSource.get(thetaName) : undefined;
        if (!thetaBlock)
          assumptions.push(
            `'${qInstName}' (abcdq0): angle '${thetaName}' is not driven by a known signal; treated as 0.`,
          );
        if (inverse) {
          // dq0 -> abc: p5 = d, abc = q, p6 = zero-sequence.
          const ins = [srcOf("p5") ?? "", srcOf("abc") ?? "", srcOf("p6") ?? "", thetaBlock ?? ""];
          if (!srcOf("p5") || !srcOf("abc"))
            assumptions.push(`'${qInstName}' (abcdq0): d/q input is not driven by a recognised signal; treated as 0.`);
          (["A", "B", "C"] as const).forEach((ph) => {
            controlBlocks.push({
              id: `${qInstName}_phase${ph}`,
              componentId: cmp.id,
              kind: `inv_abcdq0_${ph.toLowerCase()}` as EmtControlBlock["kind"],
              inputs: ins,
              params: {},
            });
          });
        } else {
          // abc -> dq0: p3 = a, abc = b, p4 = c. A single vector driver feeds all three via the abc port.
          const vec = srcOf("abc");
          const a = srcOf("p3");
          const c = srcOf("p4");
          let ins: string[];
          if (a && c && vec) ins = [a, vec, c, thetaBlock ?? ""];
          else {
            ins = [...PHASE_SUFFIX.map((s) => (vec ? `${vec}_phase${s}` : "")), thetaBlock ?? ""];
            if (!vec)
              assumptions.push(
                `'${qInstName}' (abcdq0): abc input is not driven by a recognised signal; treated as 0.`,
              );
          }
          const kinds = ["abcdq0_d", "abcdq0_q", "abcdq0_0"] as const;
          kinds.forEach((kind, i) => {
            controlBlocks.push({
              id: i === 0 ? qInstName : `${qInstName}_${kind.slice(-1)}`,
              componentId: cmp.id,
              kind,
              inputs: ins,
              params: {},
            });
          });
        }
      } else if (defn.endsWith(":voltmeter") || defn.endsWith(":voltmetergnd")) {
        // Measures the node potential against EMT ground; exposes it as a control signal.
        const bus1 = getOrCreateBus(cmp.ports[0]?.id, `${cmp.instanceName}_V`, qCmpId);
        controlBlocks.push({
          id: qInstName,
          componentId: cmp.id,
          kind: "sensor_v",
          inputs: [],
          params: {},
          sensorTarget: bus1,
        });
        PHASE_SUFFIX.forEach((s, ph) =>
          controlBlocks.push({
            id: `${qInstName}_phase${s}`,
            componentId: cmp.id,
            kind: "sensor_v",
            inputs: [],
            params: { phase: ph },
            sensorTarget: bus1,
          }),
        );
      } else if (defn.endsWith(":ammeter")) {
        // In-line ammeter: a near-zero impedance series branch plus a current sensor.
        const bus1 = getOrCreateBus(cmp.ports[0]?.id, `${cmp.instanceName}_A`, qCmpId);
        const bus2 = getOrCreateBus(cmp.ports[1]?.id, `${cmp.instanceName}_B`, qCmpId);
        branches.push({
          id: qCmpId,
          kind: "rlc",
          fromBus: bus1,
          toBus: bus2,
          resistanceOhm: 1e-4,
          inductanceH: 0,
          capacitanceF: 0,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
        buses.get(bus2)?.connectedBranchIds.push(qCmpId);
        controlBlocks.push({
          id: qInstName,
          componentId: cmp.id,
          kind: "sensor_i",
          inputs: [],
          params: {},
          sensorTarget: qCmpId,
        });
        PHASE_SUFFIX.forEach((s, ph) =>
          controlBlocks.push({
            id: `${qInstName}_phase${s}`,
            componentId: cmp.id,
            kind: "sensor_i",
            inputs: [],
            params: { phase: ph },
            sensorTarget: qCmpId,
          }),
        );
      } else if (defn.endsWith(":multimeter")) {
        const bus1 = getOrCreateBus(cmp.ports[0]?.id, `${cmp.instanceName}_A`, qCmpId);
        const bus2 = getOrCreateBus(cmp.ports[1]?.id, `${cmp.instanceName}_B`, qCmpId);
        branches.push({
          id: qCmpId,
          kind: "rlc",
          fromBus: bus1,
          toBus: bus2,
          resistanceOhm: 1e-4,
          inductanceH: 0,
          capacitanceF: 0,
        });
        buses.get(bus1)?.connectedBranchIds.push(qCmpId);
        buses.get(bus2)?.connectedBranchIds.push(qCmpId);

        const tsRaw = parseFloat(String(p["Ts"] ?? p["TS"] ?? p["T"] ?? "0.02"));
        const ts = !isNaN(tsRaw) && tsRaw > 0 ? tsRaw : 0.02;
        const sScaleRaw = parseFloat(String(p["S"] ?? p["Scale"] ?? "1.0"));
        const sScale = !isNaN(sScaleRaw) && sScaleRaw !== 0 ? sScaleRaw : 1.0;

        controlBlocks.push({
          id: qInstName,
          componentId: cmp.id,
          kind: "sensor_i",
          inputs: [],
          params: {},
          sensorTarget: qCmpId,
        });
        controlBlocks.push({
          id: `${qInstName}_V`,
          componentId: cmp.id,
          kind: "sensor_v",
          inputs: [],
          params: {},
          sensorTarget: bus1,
        });
        PHASE_SUFFIX.forEach((s, ph) => {
          controlBlocks.push({
            id: `${qInstName}_phase${s}`,
            componentId: cmp.id,
            kind: "sensor_i",
            inputs: [],
            params: { phase: ph },
            sensorTarget: qCmpId,
          });
          controlBlocks.push({
            id: `${qInstName}_V_phase${s}`,
            componentId: cmp.id,
            kind: "sensor_v",
            inputs: [],
            params: { phase: ph },
            sensorTarget: bus1,
          });
        });

        // Vrms & Irms (3-phase RMS smoothed by lag Ts)
        const fBase = project.settings.frequencyHz || 60;
        controlBlocks.push({
          id: `${qInstName}_Vrms_raw`,
          componentId: cmp.id,
          kind: "rms3ph",
          inputs: PHASE_SUFFIX.map((s) => `${qInstName}_V_phase${s}`),
          params: { F: fBase },
        });
        controlBlocks.push({
          id: `${qInstName}_Vrms`,
          componentId: cmp.id,
          kind: "lag",
          inputs: [`${qInstName}_Vrms_raw`],
          params: { G: sScale, T: ts },
        });
        controlBlocks.push({
          id: `${qInstName}_Irms_raw`,
          componentId: cmp.id,
          kind: "rms3ph",
          inputs: PHASE_SUFFIX.map((s) => `${qInstName}_phase${s}`),
          params: { F: fBase },
        });
        controlBlocks.push({
          id: `${qInstName}_Irms`,
          componentId: cmp.id,
          kind: "lag",
          inputs: [`${qInstName}_Irms_raw`],
          params: { G: sScale, T: ts },
        });

        // Instantaneous 3-phase Active Power P = va*ia + vb*ib + vc*ic -> filtered lag
        PHASE_SUFFIX.forEach((s) => {
          controlBlocks.push({
            id: `${qInstName}_p${s}`,
            componentId: cmp.id,
            kind: "mult",
            inputs: [`${qInstName}_V_phase${s}`, `${qInstName}_phase${s}`],
            params: {},
          });
        });
        controlBlocks.push({
          id: `${qInstName}_P_inst`,
          componentId: cmp.id,
          kind: "sum",
          inputs: PHASE_SUFFIX.map((s) => `${qInstName}_p${s}`),
          params: { s1: 1, s2: 1, s3: 1 },
        });
        controlBlocks.push({
          id: `${qInstName}_P`,
          componentId: cmp.id,
          kind: "lag",
          inputs: [`${qInstName}_P_inst`],
          params: { G: sScale, T: ts },
        });

        // Instantaneous 3-phase Reactive Power Q = ((vb-vc)*ia + (vc-va)*ib + (va-vb)*ic) / sqrt(3) -> filtered lag
        const qPairs: [string, string, string][] = [
          ["B", "C", "A"],
          ["C", "A", "B"],
          ["A", "B", "C"],
        ];
        qPairs.forEach(([vp, vm, ip], idx) => {
          controlBlocks.push({
            id: `${qInstName}_dv${idx}`,
            componentId: cmp.id,
            kind: "sum",
            inputs: [`${qInstName}_V_phase${vp}`, `${qInstName}_V_phase${vm}`],
            params: { s1: 1, s2: -1 },
          });
          controlBlocks.push({
            id: `${qInstName}_q${idx}`,
            componentId: cmp.id,
            kind: "mult",
            inputs: [`${qInstName}_dv${idx}`, `${qInstName}_phase${ip}`],
            params: {},
          });
        });
        controlBlocks.push({
          id: `${qInstName}_Q_inst`,
          componentId: cmp.id,
          kind: "sum",
          inputs: [0, 1, 2].map((idx) => `${qInstName}_q${idx}`),
          params: { s1: 1, s2: 1, s3: 1 },
        });
        controlBlocks.push({
          id: `${qInstName}_Q`,
          componentId: cmp.id,
          kind: "lag",
          inputs: [`${qInstName}_Q_inst`],
          params: { G: sScale / Math.sqrt(3), T: ts },
        });
      } else if ((defn.includes("breaker") || defn.includes("switch")) && !defn.endsWith(":var_switch")) {
        const p1 = cmp.ports[0]?.id;
        const p2 = cmp.ports[1]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_A`, qCmpId);
        const bus2 = getOrCreateBus(p2, `${cmp.instanceName}_B`, qCmpId);

        const statusRaw = String(p["status"] ?? p["Status"] ?? p["state"] ?? "closed").toLowerCase();
        const isOpen = statusRaw === "open" || statusRaw === "0";
        const tOpen = parseFloat(String(p["t_open"] ?? p["open_time"] ?? p["TO"] ?? "NaN"));
        const tClose = parseFloat(String(p["t_close"] ?? p["close_time"] ?? p["TC"] ?? "NaN"));
        const iChop = parseFloat(String(p["chopping_current"] ?? p["IC"] ?? "NaN"));
        const spPhase = parseInt(String(p["single_pole_phase"] ?? "NaN"), 10);

        const branch: EmtBranch = {
          id: qCmpId,
          kind: "switch",
          fromBus: bus1,
          toBus: bus2,
          resistanceOhm: isOpen ? 1e9 : 0.001,
          inductanceH: 0,
          capacitanceF: 0,
          status: isOpen ? "open" : "closed",
          openTimeSec: !isNaN(tOpen) ? tOpen : undefined,
          closeTimeSec: !isNaN(tClose) ? tClose : undefined,
          choppingCurrentAmp: !isNaN(iChop) ? iChop : undefined,
          singlePoleTripPhase: spPhase === 0 || spPhase === 1 || spPhase === 2 ? spPhase : undefined,
        };
        // PSCAD breaker1: NAME is the status signal it listens to; RON/ROFF are the contact resistances.
        const ron = paramInUnit(effectiveRawParams, ["RON", "Ron", "ron"], "ohm");
        const roff = paramInUnit(effectiveRawParams, ["ROFF", "Roff", "roff"], "ohm");
        if (ron !== undefined && Number.isFinite(ron) && ron > 0) branch.rClosedOhm = ron;
        if (roff !== undefined && Number.isFinite(roff) && roff > 0) branch.rOpenOhm = roff;
        if (defn.endsWith(":peswitch")) {
          const swType = Number(p["Type"] ?? (String(p["L"] ?? "").trim() === "D" ? 0 : 3));
          const efvdRaw = paramInUnit(effectiveRawParams, ["EFVD", "Efvd"], "kV") ?? 0;
          const efvdV = Number.isFinite(efvdRaw) && efvdRaw > 0 ? efvdRaw * 1000.0 : 0;
          const snubEnabled =
            p["SNUB"] !== undefined || p["Snub"] !== undefined
              ? Number(p["SNUB"] ?? p["Snub"] ?? 0) !== 0
              : p["RS"] !== undefined ||
                p["CS"] !== undefined ||
                p["SnubberR"] !== undefined ||
                p["SnubberC"] !== undefined;
          const rsRaw = paramInUnit(effectiveRawParams, ["RD", "RS", "Rs", "Rsnub", "SnubberR"], "ohm") ?? 0;
          const csRaw = paramInUnit(effectiveRawParams, ["CD", "CS", "Cs", "Csnub", "SnubberC"], "F") ?? 0;

          // Anode = N2 (bus2), Cathode = N1 (bus1)
          branch.fromBus = bus2;
          branch.toBus = bus1;

          const sigPort = cmp.ports.find((pt) => pt.kind === "signal");
          const gateName = String(p["G"] ?? p["Gate"] ?? p["g"] ?? p["Trigger"] ?? p["Sig"] ?? "").trim();
          const gateSrc =
            (sigPort ? signalPortSourceMap.get(sigPort.id) : undefined) ??
            (gateName ? labelSignalSource.get(gateName) : undefined);

          if (swType === 0 || String(p["L"] ?? "").trim() === "D") {
            branch.diode = true;
          } else if (p["AlphaDeg"] === undefined || gateSrc !== undefined) {
            // Gate-controlled switch (IGBT / Thyristor / GTO): starts open until gate > 0.5
            branch.status = "open";
            branch.resistanceOhm = branch.rOpenOhm ?? 1e6;
            if (gateSrc) {
              // breaker_status opens when > 0.5, so compare(u0 < 0.5 -> 1, else 0) closes switch when gate > 0.5
              controlBlocks.push({
                id: `${qCmpId}_gate`,
                componentId: cmp.id,
                kind: "compare",
                inputs: [gateSrc],
                params: { X: 0.5, Op: 2, OH: 1, OL: 0 },
                actuator: { type: "breaker_status", targetId: qCmpId },
              });
            }
          }

          branch.metadata = {
            ...branch.metadata,
            peSwitchType: swType,
            forwardVoltageDropV: efvdV,
            ...(gateSrc ? { gateSignal: gateSrc } : {}),
            ...(snubEnabled && (rsRaw > 0 || csRaw > 0) ? { snubberROhm: rsRaw, snubberCF: csRaw } : {}),
          };

          if (snubEnabled && (rsRaw > 0 || csRaw > 0)) {
            const snubId = `${qCmpId}_snub`;
            branches.push({
              id: snubId,
              kind: "rlc",
              fromBus: bus2,
              toBus: bus1,
              resistanceOhm: rsRaw > 0 ? rsRaw : 100.0,
              inductanceH: 0,
              capacitanceF: csRaw > 0 ? csRaw : 1e-8,
            });
            buses.get(bus1)?.connectedBranchIds.push(snubId);
            buses.get(bus2)?.connectedBranchIds.push(snubId);
          }
        }
        if (defn.endsWith(":breaker1")) {
          const sigName = String(p["NAME"] ?? "").trim();
          const src = sigName ? labelSignalSource.get(sigName) : undefined;
          const notes: string[] = [];
          if (src) {
            controlBlocks.push({
              id: `${qCmpId}_status`,
              kind: "sum",
              inputs: [src],
              params: {},
              actuator: { type: "breaker_status", targetId: qCmpId },
            });
            notes.push(`status signal '${sigName}' (0 = closed, 1 = open; unverified)`);
          } else {
            notes.push(`status signal '${sigName}' is not driven; held closed`);
          }
          if (!(branch.rClosedOhm !== undefined)) notes.push("RON is 0 or missing; using 0.001 ohm");
          notes.push("TD, TDR, BOpen and CLVL are ignored (instantaneous operation at current zero)");
          assumptions.push(`'${qInstName}' (breaker1): ${notes.join("; ")}.`);
        }
        branches.push(branch);
        if (!isOpen) {
          buses.get(bus1)?.connectedBranchIds.push(qCmpId);
          buses.get(bus2)?.connectedBranchIds.push(qCmpId);
        }
      } else if (defn.endsWith(":datamerge")) {
        // Bundles scalar inputs (top to bottom) into a vector; exposed per phase as identity blocks.
        const ins = cmp.ports
          .filter((pt) => pt.name !== "out")
          .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
          .map((pt) => signalPortSourceMap.get(pt.id) ?? "");
        PHASE_SUFFIX.forEach((s, i) => {
          const input = ins[i] ?? "";
          if (!input) assumptions.push(`'${qInstName}' (datamerge): input ${i + 1} is not driven; treated as 0.`);
          controlBlocks.push({ id: `${qInstName}_phase${s}`, kind: "sum", inputs: [input], params: {} });
        });
      } else if (defn.endsWith(":current_scaler")) {
        const p1 = cmp.ports[0]?.id;
        const p2 = cmp.ports[1]?.id;
        const bus1 = getOrCreateBus(p1, `${cmp.instanceName}_1`, qCmpId);
        const bus2 = cmp.ports.length > 1 ? getOrCreateBus(p2, `${cmp.instanceName}_2`, qCmpId) : "GND";
        const brId = `${qCmpId}_br`;
        branches.push({
          id: brId,
          kind: "rlc",
          fromBus: bus1,
          toBus: bus2,
          resistanceOhm: 1e-4,
          inductanceH: 0,
          capacitanceF: 0,
        });
        buses.get(bus1)?.connectedBranchIds.push(brId);
        if (buses.has(bus2)) buses.get(bus2)?.connectedBranchIds.push(brId);
        const gCdcsRaw = evalParamExpr(
          effectiveRawParams["G_CDCS"] ?? effectiveRawParams["Gain"] ?? effectiveRawParams["K"] ?? 1,
          scope,
        );
        const gCdcs = gCdcsRaw !== undefined && Number.isFinite(gCdcsRaw) ? gCdcsRaw : 1;
        controlBlocks.push({
          id: `${qCmpId}_sens`,
          componentId: cmp.id,
          kind: "sensor_i",
          inputs: [],
          params: {},
          sensorTarget: brId,
        });
        controlBlocks.push({
          id: qInstName,
          componentId: cmp.id,
          kind: "gain",
          inputs: [`${qCmpId}_sens`],
          params: { K: gCdcs, G_CDCS: gCdcs },
        });
      } else if (defn.endsWith(":random")) {
        const seedRaw = parseInt(String(p["Seed"] ?? p["seed"] ?? "12345"), 10);
        let rngState = (!isNaN(seedRaw) ? seedRaw : 12345) >>> 0 || 1;
        const minV = parseFloat(String(p["Min"] ?? p["LL"] ?? p["A"] ?? "0"));
        const maxV = parseFloat(String(p["Max"] ?? p["UL"] ?? p["B"] ?? "1"));
        const meanV = parseFloat(String(p["Mean"] ?? "0"));
        const stdV = parseFloat(String(p["Std"] ?? p["Sigma"] ?? "1"));
        const distType = Math.round(parseFloat(String(p["Type"] ?? p["Dist"] ?? "0")));
        const lo = isNaN(minV) ? 0 : minV;
        const hi = isNaN(maxV) ? 1 : maxV;
        const mean = isNaN(meanV) ? 0 : meanV;
        const std = isNaN(stdV) ? 1 : stdV;

        customFortranBlocks.push({
          id: qInstName,
          name: localName(cmp),
          referencedPorts: [],
          assignedPorts: ["out"],
          outputs: [{ portName: "out", targetId: qInstName }],
          numRealStates: 2,
          numIntStates: 1,
          params: effectiveRawParams,
          step: (ctx) => {
            rngState = (rngState + 0x6d2b79f5) >>> 0;
            let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            const u1 = Math.max(1e-12, ((t ^ (t >>> 14)) >>> 0) / 4294967296);
            let sample: number;
            if (distType === 1) {
              rngState = (rngState + 0x6d2b79f5) >>> 0;
              let t2 = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
              t2 = (t2 + Math.imul(t2 ^ (t2 >>> 7), 61 | t2)) ^ t2;
              const u2 = ((t2 ^ (t2 >>> 14)) >>> 0) / 4294967296;
              sample = mean + std * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
            } else {
              sample = lo + (hi - lo) * u1;
            }
            if (ctx.outputs) {
              if (ctx.outputs instanceof Map) ctx.outputs.set("out", sample);
              else (ctx.outputs as Record<string, number>)["out"] = sample;
            }
          },
        });
      } else if (
        defn.endsWith(":pi_ctlr") ||
        defn.endsWith(":zpi_ctlr") ||
        defn.endsWith(":pi") ||
        defn.endsWith(":gain") ||
        defn.endsWith(":sum") ||
        defn.endsWith(":realpole") ||
        defn.endsWith(":lag") ||
        defn.endsWith(":leadlag") ||
        defn.endsWith(":limit") ||
        defn.endsWith(":const") ||
        defn.endsWith(":compar") ||
        defn.endsWith(":over_current") ||
        defn.endsWith(":mult") ||
        defn.endsWith(":div") ||
        defn.endsWith(":sumjct") ||
        defn.endsWith(":emtconst") ||
        defn.endsWith(":consti") ||
        defn.endsWith(":var_pot") ||
        defn.endsWith(":scale_changer") ||
        defn.endsWith(":derivative") ||
        defn.endsWith(":hardlimit") ||
        defn.endsWith(":unity") ||
        defn.endsWith(":square") ||
        defn.endsWith(":inv") ||
        defn.endsWith(":integral") ||
        defn.endsWith(":fp_int") ||
        defn.endsWith(":select") ||
        defn.endsWith(":upramp") ||
        defn.endsWith(":range") ||
        defn.endsWith(":compare") ||
        defn.endsWith(":maxmin") ||
        defn.endsWith(":maxmin_array") ||
        defn.endsWith(":x_power_y") ||
        defn.endsWith(":tbreakn") ||
        defn.endsWith(":tbreak") ||
        defn.endsWith(":angle_resolver") ||
        defn.endsWith(":complex") ||
        defn.endsWith(":rms3ph") ||
        defn.endsWith(":rms-inst") ||
        defn.endsWith(":sign") ||
        defn.endsWith(":deadband") ||
        lowerClean === "deadband" ||
        defn.endsWith(":diffpole") ||
        defn.endsWith(":filter-hp") ||
        defn.endsWith(":exp") ||
        defn.endsWith(":monostable") ||
        defn.endsWith(":edge") ||
        defn.endsWith(":tvekta") ||
        defn.endsWith(":dynamic_datatap") ||
        defn.endsWith(":buffer") ||
        defn.endsWith(":fileread") ||
        defn.endsWith(":var_switch") ||
        defn.endsWith(":ratelimit") ||
        defn.endsWith(":xy_transfer_function") ||
        defn.endsWith(":bin_delay") ||
        defn.endsWith(":trans_filt") ||
        defn.endsWith(":time-sig") ||
        defn.endsWith(":trig") ||
        defn.endsWith(":logic_mult") ||
        defn.endsWith(":var") ||
        defn.endsWith(":sqrt") ||
        defn.endsWith(":nl_tfun") ||
        defn.endsWith(":polar_rec") ||
        defn.endsWith(":tfaultn") ||
        defn.endsWith(":trans_fcn") ||
        defn.endsWith(":sandhdefn") ||
        defn.endsWith(":sample_hold") ||
        defn.endsWith(":freq-meas") ||
        defn.endsWith(":pll") ||
        defn.endsWith(":fft") ||
        defn.endsWith(":pwm") ||
        defn.endsWith(":flip_flop") ||
        defn.endsWith(":sequencer") ||
        defn.endsWith(":tdelay") ||
        defn.endsWith(":delay") ||
        defn.endsWith(":abs") ||
        defn.endsWith(":zminusone") ||
        defn.endsWith(":sum_array") ||
        defn.endsWith(":simple_ppc") ||
        defn.endsWith(":avr_ieeet1") ||
        defn.endsWith(":exciter_st1a") ||
        defn.endsWith(":exciter_ac1a") ||
        defn.endsWith(":tgov1") ||
        defn.endsWith(":hygov") ||
        defn.endsWith(":pss1a") ||
        defn.endsWith(":wecc_regc") ||
        defn.endsWith(":wecc_reec") ||
        defn.endsWith(":wecc_repc") ||
        defn.endsWith(":timerdefn")
      ) {
        const kind: EmtControlBlock["kind"] =
          defn.endsWith(":tbreakn") ||
          defn.endsWith(":tbreak") ||
          defn.endsWith(":tfaultn") ||
          defn.endsWith(":timerdefn")
            ? "tbreakn"
            : defn.endsWith(":sign")
              ? "sign"
              : defn.endsWith(":deadband") || lowerClean === "deadband"
                ? "deadband"
                : defn.endsWith(":diffpole") || defn.endsWith(":filter-hp")
                  ? "diffpole"
                  : defn.endsWith(":exp")
                    ? "exp"
                    : defn.endsWith(":monostable")
                      ? "monostable"
                      : defn.endsWith(":edge")
                        ? "edge"
                        : defn.endsWith(":rms-inst")
                          ? "rms_inst"
                          : defn.endsWith(":x_power_y") || defn.endsWith(":sqrt")
                            ? "x_power_y"
                            : defn.endsWith(":angle_resolver") ||
                                defn.endsWith(":polar_rec") ||
                                defn.endsWith(":complex")
                              ? "angle_resolver"
                              : defn.endsWith(":abs")
                                ? "abs"
                                : defn.endsWith(":maxmin") || defn.endsWith(":maxmin_array")
                                  ? "maxmin"
                                  : defn.endsWith(":rms3ph")
                                    ? "rms3ph"
                                    : defn.endsWith(":pll")
                                      ? "pll"
                                      : defn.endsWith(":freq-meas")
                                        ? "freq_meas"
                                        : defn.endsWith(":fft")
                                          ? "fft"
                                          : defn.endsWith(":pwm")
                                            ? "pwm"
                                            : defn.endsWith(":sample_hold") || defn.endsWith(":sandhdefn")
                                              ? "sample_hold"
                                              : defn.endsWith(":flip_flop")
                                                ? "flip_flop"
                                                : defn.endsWith(":sequencer")
                                                  ? "sequencer"
                                                  : defn.endsWith(":avr_ieeet1") ||
                                                      defn.endsWith(":exciter_st1a") ||
                                                      defn.endsWith(":exciter_ac1a")
                                                    ? "ieee_exciter"
                                                    : defn.endsWith(":tgov1") || defn.endsWith(":hygov")
                                                      ? "ieee_governor"
                                                      : defn.endsWith(":pss1a")
                                                        ? "ieee_pss"
                                                        : defn.endsWith(":wecc_regc") ||
                                                            defn.endsWith(":wecc_reec") ||
                                                            defn.endsWith(":wecc_repc")
                                                          ? "wecc_ibr"
                                                          : defn.endsWith(":compare")
                                                            ? "compare"
                                                            : defn.endsWith(":trans_filt") ||
                                                                defn.endsWith(":trans_fcn")
                                                              ? "trans_filt"
                                                              : defn.endsWith(":tdelay") || defn.endsWith(":delay")
                                                                ? "tdelay"
                                                                : defn.endsWith(":zminusone")
                                                                  ? "zminusone"
                                                                  : defn.endsWith(":bin_delay")
                                                                    ? "bin_delay"
                                                                    : defn.endsWith(":range")
                                                                      ? "range"
                                                                      : defn.endsWith(":xy_transfer_function") ||
                                                                          defn.endsWith(":nl_tfun")
                                                                        ? "xy_table"
                                                                        : defn.endsWith(":ratelimit")
                                                                          ? "ratelimit"
                                                                          : defn.endsWith(":logic_mult")
                                                                            ? "logic"
                                                                            : defn.endsWith(":trig")
                                                                              ? "trig"
                                                                              : defn.endsWith(":simple_ppc")
                                                                                ? "pi"
                                                                                : defn.endsWith(":sum_array")
                                                                                  ? "sum"
                                                                                  : defn.endsWith(":time-sig")
                                                                                    ? "time_sig"
                                                                                    : defn.endsWith(":upramp")
                                                                                      ? "upramp"
                                                                                      : defn.endsWith(":select")
                                                                                        ? "select"
                                                                                        : defn.endsWith(":square")
                                                                                          ? "square"
                                                                                          : defn.endsWith(":inv")
                                                                                            ? "inv"
                                                                                            : defn.endsWith(":integral")
                                                                                              ? "integral"
                                                                                              : defn.endsWith(":fp_int")
                                                                                                ? "fp_int"
                                                                                                : defn.endsWith(
                                                                                                      ":hardlimit",
                                                                                                    )
                                                                                                  ? "limit"
                                                                                                  : defn.endsWith(
                                                                                                        ":unity",
                                                                                                      )
                                                                                                    ? "gain"
                                                                                                    : defn.endsWith(
                                                                                                          ":mult",
                                                                                                        )
                                                                                                      ? "mult"
                                                                                                      : defn.endsWith(
                                                                                                            ":div",
                                                                                                          )
                                                                                                        ? "div"
                                                                                                        : defn.endsWith(
                                                                                                              ":sumjct",
                                                                                                            )
                                                                                                          ? "sum"
                                                                                                          : defn.endsWith(
                                                                                                                ":over_current",
                                                                                                              )
                                                                                                            ? "compar"
                                                                                                            : defn.endsWith(
                                                                                                                  ":emtconst",
                                                                                                                ) ||
                                                                                                                defn.endsWith(
                                                                                                                  ":consti",
                                                                                                                ) ||
                                                                                                                defn.endsWith(
                                                                                                                  ":var",
                                                                                                                ) ||
                                                                                                                defn.endsWith(
                                                                                                                  ":var_pot",
                                                                                                                ) ||
                                                                                                                defn.endsWith(
                                                                                                                  ":var_switch",
                                                                                                                ) ||
                                                                                                                defn.endsWith(
                                                                                                                  ":fileread",
                                                                                                                )
                                                                                                              ? "const"
                                                                                                              : defn.endsWith(
                                                                                                                    ":scale_changer",
                                                                                                                  ) ||
                                                                                                                  defn.endsWith(
                                                                                                                    ":tvekta",
                                                                                                                  ) ||
                                                                                                                  defn.endsWith(
                                                                                                                    ":dynamic_datatap",
                                                                                                                  ) ||
                                                                                                                  defn.endsWith(
                                                                                                                    ":buffer",
                                                                                                                  )
                                                                                                                ? "gain"
                                                                                                                : defn.endsWith(
                                                                                                                      ":derivative",
                                                                                                                    )
                                                                                                                  ? "trans_filt"
                                                                                                                  : defn.includes(
                                                                                                                        "pi",
                                                                                                                      )
                                                                                                                    ? "pi"
                                                                                                                    : defn.includes(
                                                                                                                          "gain",
                                                                                                                        )
                                                                                                                      ? "gain"
                                                                                                                      : defn.includes(
                                                                                                                            "sum",
                                                                                                                          )
                                                                                                                        ? "sum"
                                                                                                                        : defn.includes(
                                                                                                                              "leadlag",
                                                                                                                            )
                                                                                                                          ? "leadlag"
                                                                                                                          : defn.includes(
                                                                                                                                "pole",
                                                                                                                              ) ||
                                                                                                                              defn.includes(
                                                                                                                                "lag",
                                                                                                                              )
                                                                                                                            ? "lag"
                                                                                                                            : defn.includes(
                                                                                                                                  "limit",
                                                                                                                                )
                                                                                                                              ? "limit"
                                                                                                                              : defn.includes(
                                                                                                                                    "compar",
                                                                                                                                  )
                                                                                                                                ? "compar"
                                                                                                                                : "const";
        const params: Record<string, number> = {};
        for (const [k, v] of Object.entries(p)) {
          const num = typeof v === "number" ? v : parseFloat(String(v));
          if (!isNaN(num)) params[k] = num;
        }
        if (defn.endsWith(":sqrt")) {
          params["Y"] = 0.5;
        } else if (defn.endsWith(":derivative")) {
          params["B0"] = 0;
          params["B1"] = params["G"] ?? params["K"] ?? 1;
          params["A0"] = 1;
          params["A1"] = params["T"] ?? 0.01;
        } else if (defn.endsWith(":freq-meas") || defn.endsWith(":pll")) {
          params["F0"] ??= project.settings.frequencyHz;
        } else if (defn.endsWith(":wecc_reec")) {
          params["Mode"] ??= 1;
        } else if (defn.endsWith(":tbreak")) {
          const to = paramInUnit(effectiveRawParams, ["TO", "T0", "To"], "s") ?? params["TO"] ?? 1.0;
          const tc = paramInUnit(effectiveRawParams, ["TC", "Tc"], "s") ?? params["TC"] ?? 1.05;
          params["TO1"] = to;
          if (tc > to) params["TO2"] = tc;
          params["INIT"] = params["INIT"] ?? params["Init"] ?? 0;
        } else if (defn.endsWith(":timerdefn")) {
          const tStart =
            paramInUnit(effectiveRawParams, ["T1", "T0", "Tstart", "Ts", "T", "TO1"], "s") ??
            params["T1"] ??
            params["T0"] ??
            params["T"] ??
            0;
          const tEnd =
            paramInUnit(effectiveRawParams, ["T2", "Tend", "Te", "TO2"], "s") ?? params["T2"] ?? params["TO2"];
          params["TO1"] = tStart;
          if (tEnd !== undefined && tEnd > tStart) {
            params["TO2"] = tEnd;
          } else if (params["Dur"] !== undefined && params["Dur"] > 0) {
            params["TO2"] = tStart + params["Dur"];
          }
          params["INIT"] = params["INIT"] ?? params["Init"] ?? params["Y0"] ?? 0;
        } else if (defn.endsWith(":trans_filt")) {
          synthesizeTransFiltParams(params, project.settings.frequencyHz || 60);
        }
        if (kind === "upramp" && (params["X2"] === undefined || params["Y2"] === undefined)) {
          assumptions.push(`'${qInstName}' (upramp): X2/Y2 did not evaluate to numbers; defaulted to 1.`);
        }
        if (kind === "tbreakn") {
          const bad = ["TO1", "TO2"].filter((k) => params[k] === undefined);
          assumptions.push(
            bad.length > 0
              ? `'${qInstName}' (tbreakn): ${bad.join("/")} did not evaluate to a number; defaulted to 0 s. Status 0 = closed, 1 = open (unverified).`
              : `'${qInstName}' (tbreakn): status 0 = closed, 1 = open; INIT=1 starts closed (unverified).`,
          );
        }
        if (kind === "x_power_y") {
          assumptions.push(
            `'${qInstName}' (x_power_y): in^y with y=${params["y"] ?? 1}; negative base ${Number(params["xneg"] ?? 0) === 0 ? "clamped to 0" : "passed to pow"} (unverified).`,
          );
        }
        if (kind === "angle_resolver") {
          const flags = ["IPUnit", "OPUnit", "OPRange"].map((k) => params[k] ?? 0);
          assumptions.push(
            flags.every((f) => f === 0)
              ? `'${qInstName}' (angle_resolver): radians in/out wrapped to [-pi, pi] (unverified).`
              : `'${qInstName}' (angle_resolver): IPUnit/OPUnit/OPRange ${flags.join("/")} not supported; wrapped to [-pi, pi] in radians.`,
          );
        }
        if (kind === "maxmin") {
          assumptions.push(
            `'${qInstName}' (maxmin): Type ${params["Type"] ?? 1} taken as ${params["Type"] === 2 ? "minimum" : "maximum"} over the single wired input; flags A-G ignored (unverified).`,
          );
        }
        if (kind === "rms3ph") {
          assumptions.push(
            `'${qInstName}' (rms3ph): modelled as sqrt(mean square of the 3 phases) through a first-order lag Ts; Type, Scale, NSAM and View ignored (unverified).`,
          );
        }
        if (kind === "compare") {
          assumptions.push(
            params["X"] === undefined
              ? `'${qInstName}' (compare): X did not evaluate to a number; threshold defaulted to 0.`
              : `'${qInstName}' (compare): modelled as OH when input > X, else OL (unverified).`,
          );
        }
        if (kind === "range") {
          const missing = ["XL", "XU", "OL", "OM", "OH"].filter((k) => params[k] === undefined);
          assumptions.push(
            missing.length > 0
              ? `'${qInstName}' (range): ${missing.join("/")} did not evaluate to numbers; defaulted to 0.`
              : `'${qInstName}' (range): modelled as OL below XL, OH above XU, else OM (unverified).`,
          );
        }
        if (kind === "bin_delay") {
          const missing = ["T", "Toff"].filter((k) => params[k] === undefined);
          assumptions.push(
            missing.length > 0
              ? `'${qInstName}' (bin_delay): ${missing.join("/")} did not evaluate to a number; that delay defaulted to 0 s.`
              : `'${qInstName}' (bin_delay): input > 0.5 is on; T delays the rising edge, Toff the falling edge, starting at INITST=${params["INITST"] ?? 0}; the INTR setting is ignored (unverified).`,
          );
        }
        if (kind === "xy_table") {
          const n = Math.trunc(params["N"] ?? 0);
          let ok = 0;
          for (let k = 1; k <= n; k++) if (params[`X${k}`] !== undefined && params[`Y${k}`] !== undefined) ok++;
          const modes = `Mode=${params["Mode"] ?? "?"} Method=${params["Method"] ?? "?"} InType=${params["InType"] ?? "?"} Per=${params["Per"] ?? "?"}`;
          assumptions.push(
            ok < n
              ? `'${qInstName}' (xy_transfer_function): only ${ok} of ${n} X/Y points evaluated to numbers; unevaluated points are skipped.`
              : `'${qInstName}' (xy_transfer_function): piecewise-linear table through ${n} points, end values held outside the range, not periodic; ${modes}, File and the Kx/Ky/Xoff/Yoff order are not interpreted (unverified).`,
          );
        }
        if (kind === "ratelimit") {
          const missing = ["IR", "DR"].filter((k) => params[k] === undefined);
          assumptions.push(
            missing.length > 0
              ? `'${qInstName}' (ratelimit): ${missing.join("/")} did not evaluate to numbers; that direction is unlimited.`
              : `'${qInstName}' (ratelimit): IR/DR taken as rise/fall rate limits per second (unverified).`,
          );
        }
        if (kind === "logic") {
          const t = Math.trunc(params["Type"] ?? 0);
          assumptions.push(
            t >= 0 && t <= 5
              ? `'${qInstName}' (logic_mult): Type ${t} mapped to ${["AND", "OR", "NAND", "NOR", "XOR", "XNOR"][t]} (unverified).`
              : `'${qInstName}' (logic_mult): Type ${t} is not recognised; treated as AND.`,
          );
        }
        if (kind === "trig") {
          const t = Math.trunc(params["Type"] ?? 1);
          if (t !== 1 && t !== 2)
            assumptions.push(`'${qInstName}' (trig): Type ${t} is not supported (only 1 = sin, 2 = cos); output is 0.`);
          else assumptions.push(`'${qInstName}' (trig): Type ${t} mapped to ${t === 1 ? "sin" : "cos"} (unverified).`);
        }
        const explicitInputs = String(p["inputs"] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

        // If explicit 'inputs' parameter is omitted, resolve upstream block IDs from graphical <Wire> connections
        const wiredInputs: string[] = [];
        if (explicitInputs.length === 0) {
          const isSumjct = defn.endsWith(":sumjct");
          const sumPortFlag: Record<string, string> = { in1: "D", in2: "B", in3: "F" };
          const hasSumFlags = isSumjct && (p["D"] !== undefined || p["B"] !== undefined || p["F"] !== undefined);
          for (const pt of cmp.ports) {
            if (pt.kind === "signal" && pt.name !== "out") {
              let signWeight: number | undefined;
              if (hasSumFlags) {
                const flagKey = sumPortFlag[pt.name];
                if (flagKey) {
                  const w = Number(p[flagKey] ?? 1);
                  if (w === 0) continue;
                  if (Number.isFinite(w)) signWeight = w;
                }
              }
              const srcBlock = signalPortSourceMap.get(pt.id);
              if (srcBlock) {
                wiredInputs.push(srcBlock);
                if (signWeight !== undefined && params[`s${wiredInputs.length}`] === undefined) {
                  params[`s${wiredInputs.length}`] = signWeight;
                }
              }
            }
          }
        }

        let blockInputs = explicitInputs.length > 0 ? explicitInputs : wiredInputs;
        // A 3-phase vector driver feeds rms3ph through its per-phase signals.
        if (kind === "rms3ph") {
          const vec = blockInputs[0];
          blockInputs = vec ? PHASE_SUFFIX.map((s) => `${vec}_phase${s}`) : [];
          if (!vec)
            assumptions.push(`'${qInstName}' (rms3ph): input is not driven by a recognised signal; treated as 0.`);
        }
        controlBlocks.push({
          id: qInstName,
          componentId: cmp.id,
          kind,
          inputs: blockInputs,
          params,
        });
        if (Number(p["Dim"]) === 3 && ["const", "mult", "div", "sum", "gain", "limit"].includes(kind)) {
          vectorBlocks.push({ id: qInstName, kind, inputs: blockInputs, params });
        }
      } else {
        // Fallback: Check if definition has custom Branch, Fortran/Dsdyn, or Dsout script segments
        const defGraphic =
          project.definitions?.get(cleanDefn) ??
          project.definitions?.get(rawDefn) ??
          project.definitions?.get(cmp.definitionName);
        const branchSeg = defGraphic?.scriptSegments?.get("branch");
        if (branchSeg?.content) {
          const parsedBranches = parseBranchSegment(branchSeg.content, cmp.parameters);
          const resolveNodeBus = (nodeName: string): string => {
            const lower = nodeName.toLowerCase();
            if (lower === "0" || lower === "gnd" || lower === "ground") return "0";
            const pt = cmp.ports.find((ptItem) => ptItem.name.toLowerCase() === lower);
            const mapped = pt ? portToBusMap.get(pt.id) : undefined;
            if (mapped) return mapped;
            const internalId = `${qInstName}_${nodeName}`;
            if (!buses.has(internalId)) {
              buses.set(internalId, {
                id: internalId,
                name: internalId,
                baseKv: 230.0,
                phaseCount: 3,
                connectedBranchIds: [],
              });
            }
            return internalId;
          };
          parsedBranches.forEach((pb, bi) => {
            const fBus = resolveNodeBus(pb.fromNode);
            const tBus = resolveNodeBus(pb.toNode);
            const evalVal = (rawVal: string | number | undefined): number => {
              if (typeof rawVal === "number") return Number.isFinite(rawVal) ? rawVal : 0;
              if (typeof rawVal === "string") {
                const evaluated = evalParamExpr(rawVal, scope);
                if (typeof evaluated === "number" && Number.isFinite(evaluated)) return evaluated;
              }
              return 0;
            };
            const brId = pb.name ? `${qInstName}_${pb.name}` : `${qInstName}_br${bi + 1}`;
            if (pb.kind === "passive") {
              branches.push({
                id: brId,
                kind: "rlc",
                fromBus: fBus,
                toBus: tBus,
                resistanceOhm: evalVal(pb.r),
                inductanceH: evalVal(pb.l),
                capacitanceF: evalVal(pb.c),
              });
            } else if (pb.kind === "breaker") {
              const rOff = pb.extra ? Number(pb.extra.split(/\s+/)[0]) : 1e6;
              branches.push({
                id: brId,
                kind: "switch",
                fromBus: fBus,
                toBus: tBus,
                resistanceOhm: 0.001,
                inductanceH: 0,
                capacitanceF: 0,
                status: "closed",
                rOpenOhm: Number.isFinite(rOff) && rOff > 0 ? rOff : 1e6,
              });
            } else if (pb.kind === "ammeter") {
              branches.push({
                id: brId,
                kind: "rlc",
                fromBus: fBus,
                toBus: tBus,
                resistanceOhm: 1e-4,
                inductanceH: 0,
                capacitanceF: 0,
              });
            }
          });
        }

        const fortranSeg = defGraphic?.scriptSegments?.get("fortran") ?? defGraphic?.scriptSegments?.get("dsdyn");
        const dsoutSeg = defGraphic?.scriptSegments?.get("dsout");
        if (fortranSeg?.content || dsoutSeg?.content) {
          try {
            const compiledDyn = fortranSeg?.content
              ? getCompiledFortranCached(fortranSeg.content, effectiveRawParams)
              : undefined;
            const compiledOut = dsoutSeg?.content
              ? getCompiledFortranCached(dsoutSeg.content, effectiveRawParams)
              : undefined;
            const primary = compiledDyn ?? compiledOut!;
            const allReferenced = Array.from(
              new Set([...(compiledDyn?.referencedPorts ?? []), ...(compiledOut?.referencedPorts ?? [])]),
            );
            const allAssigned = Array.from(
              new Set([...(compiledDyn?.assignedPorts ?? []), ...(compiledOut?.assignedPorts ?? [])]),
            );

            const blockInputs: { portName: string; sourceId?: string | undefined }[] = [];
            for (const refPort of allReferenced) {
              const pt = cmp.ports.find((p) => p.name.toLowerCase() === refPort.toLowerCase());
              const srcId = pt ? (signalPortSourceMap.get(pt.id) ?? portToBusMap.get(pt.id)) : undefined;
              blockInputs.push({ portName: refPort, sourceId: srcId });
            }
            const blockOutputs: { portName: string; targetId?: string | undefined }[] = [];
            for (const asgPort of allAssigned) {
              const targetId = allAssigned.length === 1 ? qInstName : `${qInstName}_${asgPort}`;
              blockOutputs.push({ portName: asgPort, targetId });
            }

            customFortranBlocks.push({
              id: qInstName,
              name: localName(cmp),
              referencedPorts: allReferenced,
              assignedPorts: allAssigned,
              inputs: blockInputs,
              outputs: blockOutputs,
              numRealStates: Math.max(
                compiledDyn?.numRealStates ?? 0,
                compiledOut?.numRealStates ?? 0,
                primary.numRealStates,
              ),
              numIntStates: Math.max(
                compiledDyn?.numIntStates ?? 0,
                compiledOut?.numIntStates ?? 0,
                primary.numIntStates,
              ),
              ...(compiledDyn ? { step: compiledDyn.step } : {}),
              ...(compiledOut ? { dsoutStep: compiledOut.step } : {}),
              scriptSource: fortranSeg?.content ?? dsoutSeg?.content,
              ...(dsoutSeg?.content ? { dsoutScriptSource: dsoutSeg.content } : {}),
              scriptLang: "fortran",
              params: effectiveRawParams,
            });
          } catch {
            assumptions.push(`'${qInstName}' (${cleanDefn}): Custom Fortran script could not be lowered.`);
          }
        } else {
          const cSeg = defGraphic?.scriptSegments?.get("c");
          if (cSeg?.content) {
            try {
              const compiledC = getCompiledCCached(cSeg.content, effectiveRawParams);
              const blockInputs: { portName: string; sourceId?: string | undefined }[] = [];
              for (const refPort of compiledC.referencedPorts) {
                const pt = cmp.ports.find((p) => p.name.toLowerCase() === refPort.toLowerCase());
                const srcId = pt ? (signalPortSourceMap.get(pt.id) ?? portToBusMap.get(pt.id)) : undefined;
                blockInputs.push({ portName: refPort, sourceId: srcId });
              }
              const blockOutputs: { portName: string; targetId?: string | undefined }[] = [];
              for (const asgPort of compiledC.assignedPorts) {
                const targetId = compiledC.assignedPorts.length === 1 ? qInstName : `${qInstName}_${asgPort}`;
                blockOutputs.push({ portName: asgPort, targetId });
              }
              const realArr = new Float64Array(Math.max(1, compiledC.numRealStates));
              const intArr = new Int32Array(Math.max(1, compiledC.numIntStates));
              const staticState = new Map<string, number | number[]>();
              customFortranBlocks.push({
                id: qInstName,
                name: localName(cmp),
                referencedPorts: compiledC.referencedPorts,
                assignedPorts: compiledC.assignedPorts,
                inputs: blockInputs,
                outputs: blockOutputs,
                numRealStates: compiledC.numRealStates,
                numIntStates: compiledC.numIntStates,
                scriptSource: cSeg.content,
                scriptLang: "c",
                params: effectiveRawParams,
                step: (ctx) => {
                  compiledC.step({
                    time: ctx.time ?? 0,
                    dt: ctx.dt ?? 50e-6,
                    firstStep: Boolean(ctx.firstStep),
                    getInput: (port) => {
                      const inp = ctx.inputs;
                      if (!inp) return 0;
                      if (typeof inp === "function") return inp(port);
                      if (inp instanceof Map) return inp.get(port) ?? 0;
                      return inp[port] ?? 0;
                    },
                    setOutput: (port, val) => {
                      const out = ctx.outputs;
                      if (!out) return;
                      if (out instanceof Map) out.set(port, val);
                      else out[port] = val;
                    },
                    statesReal: realArr,
                    statesInt: intArr,
                    staticState,
                  });
                },
              });
            } catch {
              assumptions.push(`'${qInstName}' (${cleanDefn}): Custom C script could not be lowered.`);
            }
          }
        }
      }
    }
    for (const cmp of mod.components) {
      const defLower = cmp.definitionName.toLowerCase();
      if (defLower !== "pgb" && defLower !== "master:pgb") continue;
      const chName = String(cmp.parameters["Name"] ?? cmp.id).trim();
      const group = cmp.parameters["Group"] !== undefined ? String(cmp.parameters["Group"]).trim() : undefined;
      const min = cmp.parameters["Min"] !== undefined ? Number(cmp.parameters["Min"]) : undefined;
      const max = cmp.parameters["Max"] !== undefined ? Number(cmp.parameters["Max"]) : undefined;
      const scale = cmp.parameters["Scale"] !== undefined ? Number(cmp.parameters["Scale"]) : undefined;
      let sourceSignal: string | undefined;
      for (const pt of cmp.ports) {
        const mapped = signalPortSourceMap.get(pt.id);
        if (mapped) {
          sourceSignal = mapped;
          break;
        }
      }
      if (!sourceSignal && labelSignalSource.has(chName)) {
        sourceSignal = labelSignalSource.get(chName);
      }
      pgbChannels.push({
        id: cmp.id,
        name: chName,
        group,
        min: Number.isFinite(min) ? min : undefined,
        max: Number.isFinite(max) ? max : undefined,
        scale: Number.isFinite(scale) ? scale : undefined,
        sourceSignal,
      });
    }
    for (const cmp of mod.components) {
      const defLower = cmp.definitionName.toLowerCase();
      const isGraph =
        defLower === "graphframe" ||
        defLower === "master:graphframe" ||
        defLower === "overlaygraph" ||
        defLower === "master:overlaygraph" ||
        defLower === "polygraph" ||
        defLower === "master:polygraph";
      if (!isGraph) continue;
      const kind: "graphframe" | "overlay" | "poly" = defLower.includes("overlay")
        ? "overlay"
        : defLower.includes("poly")
          ? "poly"
          : "graphframe";
      const title = String(cmp.parameters["Title"] ?? cmp.parameters["Name"] ?? cmp.id).trim();
      const min = cmp.parameters["Min"] !== undefined ? Number(cmp.parameters["Min"]) : undefined;
      const max = cmp.parameters["Max"] !== undefined ? Number(cmp.parameters["Max"]) : undefined;
      const rawCurves = cmp.parameters["Curves"] ?? cmp.parameters["Signals"] ?? cmp.parameters["Channels"];
      const curves =
        typeof rawCurves === "string"
          ? rawCurves
              .split(/[,\s;]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      graphFrames.push({
        id: cmp.id,
        title,
        kind,
        curves,
        min: Number.isFinite(min) ? min : undefined,
        max: Number.isFinite(max) ? max : undefined,
      });
    }
    if (mod.graphFrames && mod.graphFrames.length > 0) {
      const pgbById = new Map(pgbChannels.map((ch) => [ch.id, ch]));
      for (const gf of mod.graphFrames) {
        const resolvedCurves = gf.curves.map((c) => {
          const matchedPgb = pgbById.get(c);
          if (matchedPgb) return matchedPgb.name;
          return c;
        });
        graphFrames.push({
          ...gf,
          id: qualifyId(gf.id),
          curves: resolvedCurves,
        });
      }
    }
  }

  const rootScope: ParamScope = new Map();
  if (project.globalSubstitutions) {
    for (const [k, v] of Object.entries(project.globalSubstitutions)) {
      setScopeParam(rootScope, k, v, rootScope);
    }
  }
  processModule(project.rootModule, "", new Map<string, string>(), new Set<string>(["Main"]), rootScope);

  // Expand Dim=3 vector blocks into per-phase scalar blocks. Inputs follow their own phase signal when
  // one exists, otherwise they broadcast as a scalar.
  {
    const have = new Set(controlBlocks.map((b) => b.id));
    for (const v of vectorBlocks) {
      PHASE_SUFFIX.forEach((s) => {
        controlBlocks.push({
          id: `${v.id}_phase${s}`,
          kind: v.kind,
          inputs: v.inputs.map((i) => (have.has(`${i}_phase${s}`) ? `${i}_phase${s}` : i)),
          params: v.params,
        });
      });
    }
  }

  // Inputs that name a block which does not exist (e.g. per-phase taps of a non-sensor vector driver)
  // evaluate as 0 in the solver; surface them instead of failing silently.
  const knownBlocks = new Set(controlBlocks.map((b) => b.id));
  for (const cb of controlBlocks) {
    if (!cb.kind.startsWith("abcdq0_") || cb.kind !== "abcdq0_d") continue;
    const dangling = cb.inputs.filter((id) => id !== "" && !knownBlocks.has(id));
    if (dangling.length > 0) {
      assumptions.push(`'${cb.id}' (abcdq0): input signal '${dangling[0]}' has no per-phase source; treated as 0.`);
    }
  }

  const saturableTransformers = transformers.filter((x) => x.saturation);

  return {
    buses,
    branches,
    transformers,
    saturableTransformers: saturableTransformers.length > 0 ? saturableTransformers : undefined,
    transmissionLines,
    fmuInstances,
    sources,
    currentSources: currentSources.length > 0 ? currentSources : undefined,
    faults: faults.length > 0 ? faults : undefined,
    surgeArresters: surgeArresters.length > 0 ? surgeArresters : undefined,
    synchronousMachines: synchronousMachines.length > 0 ? synchronousMachines : undefined,
    inductionMachines: inductionMachines.length > 0 ? inductionMachines : undefined,
    converterBridges: converterBridges.length > 0 ? converterBridges : undefined,
    protectionRelays: protectionRelays.length > 0 ? protectionRelays : undefined,
    controlBlocks: controlBlocks.length > 0 ? controlBlocks : undefined,
    customFortranBlocks: customFortranBlocks.length > 0 ? customFortranBlocks : undefined,
    pgbChannels: pgbChannels.length > 0 ? pgbChannels : undefined,
    graphFrames: graphFrames.length > 0 ? graphFrames : undefined,
    voltageDependentLoads: voltageDependentLoads.length > 0 ? voltageDependentLoads : undefined,
    assumptions: assumptions.length > 0 ? assumptions : undefined,
    nominalFrequencyHz: project.settings.frequencyHz,
  };
}

/**
 * Converts an extracted PSCAD `EmtNetlist` directly into an `EmtCircuitDefinition`
 * ready for `@modelscript/simulate`'s `EmtSolver`.
 */
export function netlistToEmtCircuit(netlist: EmtNetlist) {
  // 1. Exclude reference ground nodes ("0" and "GND") from the active nodal admittance bus list
  const buses = Array.from(netlist.buses.keys()).filter((b) => b !== "0" && b !== "GND");

  // 2. Map passive RLC branches and circuit breakers/switches
  const rlc = netlist.branches
    .filter((b) => b.kind === "rlc")
    .map((b) => ({
      id: b.id,
      from: b.fromBus,
      to: b.toBus,
      r: b.resistanceOhm,
      l: b.inductanceH,
      c: b.capacitanceF,
    }));

  const breakers = netlist.branches
    .filter((b) => b.kind === "switch")
    .map((b) => ({
      id: b.id,
      from: b.fromBus,
      to: b.toBus,
      closedInitially: b.status !== "open",
      openTimeSec: b.openTimeSec,
      closeTimeSec: b.closeTimeSec,
      choppingCurrentAmp: b.choppingCurrentAmp,
      rClosedOhm: b.rClosedOhm,
      rOpenOhm: b.rOpenOhm,
      diode: b.diode,
      // Convert numeric 0/1/2 phase index into symbolic phase identifier ("A" | "B" | "C")
      singlePoleTripPhase:
        b.singlePoleTripPhase === 0
          ? ("A" as const)
          : b.singlePoleTripPhase === 1
            ? ("B" as const)
            : b.singlePoleTripPhase === 2
              ? ("C" as const)
              : undefined,
    }));

  // 3. Map two-winding transformers, saturable transformers, distributed-parameter lines/cables, and FMU interfaces
  const linearTransformers: {
    id: string;
    primaryBus: string;
    secondaryBus: string;
    mvaRating: number;
    primaryKv: number;
    secondaryKv: number;
    leakageReactancePu: number;
    windingConnection: "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D";
  }[] = [];

  const saturableTransformers: {
    id: string;
    primaryBus: string;
    secondaryBus: string;
    ratedMva: number;
    primaryKv: number;
    secondaryKv: number;
    leakageReactancePu: number;
    coreModel: "PIECEWISE_LINEAR" | "JILES_ATHERTON";
    lUnsatH?: number | undefined;
    lSatH?: number | undefined;
    kneeFluxWb?: number | undefined;
    remanentFluxWb?: number | undefined;
    jaParams?: EmtTransformer["jaParams"] | undefined;
  }[] = [];

  for (const x of netlist.transformers) {
    if (x.saturation) {
      saturableTransformers.push({
        id: x.id,
        primaryBus: x.fromBus,
        secondaryBus: x.toBus,
        ratedMva: x.mvaRating,
        primaryKv: x.primaryKv,
        secondaryKv: x.secondaryKv,
        leakageReactancePu: x.leakageReactancePu,
        coreModel: x.coreModel ?? "PIECEWISE_LINEAR",
        lUnsatH: x.lUnsatH,
        lSatH: x.lSatH,
        kneeFluxWb: x.kneeFluxWb,
        remanentFluxWb: x.remanentFluxWb,
        jaParams: x.jaParams,
      });
    } else {
      linearTransformers.push({
        id: x.id,
        primaryBus: x.fromBus,
        secondaryBus: x.toBus,
        mvaRating: x.mvaRating,
        primaryKv: x.primaryKv,
        secondaryKv: x.secondaryKv,
        leakageReactancePu: x.leakageReactancePu,
        windingConnection: x.windingConnection,
      });
    }
  }

  const transmissionLines = netlist.transmissionLines.map((l) => ({
    id: l.id,
    from: l.fromBus,
    to: l.toBus,
    lengthKm: l.lengthKm,
    rPerKm: l.rPerKm,
    lPerKm: l.lPerKm,
    cPerKm: l.cPerKm,
    r0PerKm: l.r0PerKm,
    l0PerKm: l.l0PerKm,
    c0PerKm: l.c0PerKm,
    modelType: l.modelType,
    isCable: l.isCable,
    coreRadiusM: l.coreRadiusM,
    insulationRadiusM: l.insulationRadiusM,
    towerHeightM: l.towerHeightM,
    phaseSpacingM: l.phaseSpacingM,
    conductorRadiusM: l.conductorRadiusM,
    bundleCount: l.bundleCount,
    bundleSpacingM: l.bundleSpacingM,
    poles: l.poles,
    residues: l.residues,
    d0: l.d0,
    insulationEpsR: l.insulationEpsR,
    burialDepthM: l.burialDepthM,
    soilResistivityOhmM: l.soilResistivityOhmM,
  }));

  const fmuInstances = netlist.fmuInstances.map((f) => ({
    id: f.id,
    bus: f.busConnection,
    ratedMva: f.ratedMva,
    ratedKv: f.ratedKv,
  }));

  // 4. Map Thevenin/ideal AC voltage sources, timed faults, and nonlinear MOV surge arresters
  const sources = netlist.sources.map((s) => ({
    id: s.id,
    bus: s.bus,
    vPeakKv: s.vPeakKv,
    freqHz: s.frequencyHz,
    phaseRad: s.phaseRad,
    rSource: s.rSourceOhm,
    rSourceOhm: s.rSourceOhm,
    rSourceSpecified: s.rSourceSpecified,
    lSourceH: s.lSourceH,
    dc: s.dc,
  }));

  const currentSources = netlist.currentSources?.map((s) => {
    if (s.parallelConductance && s.parallelConductance > 0) {
      rlc.push({
        id: `${s.id}_shunt`,
        from: s.bus,
        to: "0",
        r: 1.0 / s.parallelConductance,
        l: 0,
        c: 0,
      });
    }
    return {
      id: s.id,
      bus: s.bus,
      iPeakA: s.iPeakA ?? 0,
      freqHz: s.frequencyHz ?? 0,
      phaseRad: s.phaseRad ?? 0,
    };
  });

  const faults = netlist.faults?.map((f) => ({
    id: f.id,
    bus: f.bus,
    faultType: f.faultType,
    startSec: f.startSec,
    endSec: f.endSec,
    durationSec: Math.max(0, f.endSec - f.startSec),
    rFaultOhm: f.rFaultOhm,
    faultResistanceOhm: f.rFaultOhm,
  }));

  const surgeArresters = netlist.surgeArresters?.map((arr) => ({
    id: arr.id,
    bus: arr.fromBus,
    fromBus: arr.fromBus,
    toBus: arr.toBus,
    ratedKv: arr.vRefKv,
    protectionLevelKv: arr.vRefKv,
    vRefKv: arr.vRefKv,
  }));

  // 5. Map rotating machines (Park dq0 synchronous & induction machines) and power-electronic converters
  const synchronousMachines = netlist.synchronousMachines?.map((sm) => ({
    id: sm.id,
    bus: sm.bus,
    ratedMva: sm.ratedMva,
    ratedKv: sm.ratedKvLL,
    ratedKvLL: sm.ratedKvLL,
    freqHz: sm.frequencyHz,
    frequencyHz: sm.frequencyHz,
    xd: sm.xd,
    xq: sm.xq,
    xdPrime: sm.xdPrime,
    xqPrime: sm.xqPrime,
    xdSub: sm.xdSub,
    xqSub: sm.xqSub,
    xdDoublePrime: sm.xdSub,
    xqDoublePrime: sm.xqSub,
    inertiaConstantH: sm.hInertiaSec,
    hInertiaSec: sm.hInertiaSec,
    dampingD: sm.dampingPu,
    dampingPu: sm.dampingPu,
    mechanicalPowerPu: sm.mechanicalPowerPu,
    fieldVoltagePu: sm.fieldVoltagePu,
  }));

  const inductionMachines = netlist.inductionMachines?.map((im) => ({
    id: im.id,
    bus: im.bus,
    ratedMva: im.ratedMva,
    ratedKv: im.ratedKvLL,
    ratedKvLL: im.ratedKvLL,
    nominalFreqHz: im.frequencyHz,
    machineType: im.machineType,
    rsPu: im.rsPu,
    xsPu: im.xsPu,
    xmPu: im.xmPu,
    rrPu: im.rrPu,
    xrPu: im.xrPu,
    inertiaConstantH: im.hInertiaSec,
    dampingD: im.dampingPu,
    mechanicalTorquePu: im.mechanicalTorquePu,
    initialSlip: im.initialSlip,
    vRotorDPu: im.vRotorDPu,
    vRotorQPu: im.vRotorQPu,
    crowbarResistancePu: im.crowbarResistancePu,
    crowbarTriggerCurrentPu: im.crowbarTriggerCurrentPu,
  }));

  const converterBridges = netlist.converterBridges?.map((cb) => ({
    id: cb.id,
    bus: cb.acBus,
    acBus: cb.acBus,
    topology: cb.kind,
    kind: cb.kind,
    ratedKv: cb.ratedKvLL,
    ratedKvLL: cb.ratedKvLL,
    ratedMva: cb.ratedMva,
    dcLinkKv: cb.vDcNominalKv,
    vDcNominalKv: cb.vDcNominalKv,
    carrierFreqHz: cb.carrierFreqHz,
    firingAngleDeg: cb.firingAngleDeg,
    numSubmodulesPerArm: cb.numSubmodulesPerArm,
    submoduleCapacitanceF: cb.submoduleCapacitanceF,
    armInductanceH: cb.armInductanceH,
  }));

  const protectionRelays = netlist.protectionRelays?.map((pr) => ({
    ...pr,
  }));

  // 6. Map Continuous System Modeling Functions (CSMF) signal-flow control blocks
  const csmfBlocks = netlist.controlBlocks?.map((cb) => ({
    id: cb.id,
    kind: cb.kind,
    inputs: cb.inputs,
    params: cb.params,
    ...(cb.sensorTarget !== undefined ? { sensorTarget: cb.sensorTarget } : {}),
    ...(cb.actuator !== undefined ? { actuator: cb.actuator } : {}),
  }));

  // 7. Map custom procedural Fortran/C blocks
  const customFortranBlocks = netlist.customFortranBlocks?.map((fb) => ({
    id: fb.id,
    name: fb.name,
    referencedPorts: fb.referencedPorts,
    assignedPorts: fb.assignedPorts,
    numRealStates: fb.numRealStates,
    numIntStates: fb.numIntStates,
    inputs: fb.inputs,
    outputs: fb.outputs,
    step: fb.step,
    ...(fb.dsoutStep !== undefined ? { dsoutStep: fb.dsoutStep } : {}),
    ...(fb.scriptSource !== undefined ? { scriptSource: fb.scriptSource } : {}),
    ...(fb.dsoutScriptSource !== undefined ? { dsoutScriptSource: fb.dsoutScriptSource } : {}),
    ...(fb.scriptLang !== undefined ? { scriptLang: fb.scriptLang } : {}),
    ...(fb.params !== undefined ? { params: fb.params } : {}),
  }));

  return {
    buses,
    rlc,
    breakers: breakers.length > 0 ? breakers : undefined,
    transformers: linearTransformers.length > 0 ? linearTransformers : undefined,
    saturableTransformers: saturableTransformers.length > 0 ? saturableTransformers : undefined,
    transmissionLines: transmissionLines.length > 0 ? transmissionLines : undefined,
    fmuInstances: fmuInstances.length > 0 ? fmuInstances : undefined,
    sources: sources.length > 0 ? sources : undefined,
    currentSources: currentSources && currentSources.length > 0 ? currentSources : undefined,
    faults: faults && faults.length > 0 ? faults : undefined,
    surgeArresters: surgeArresters && surgeArresters.length > 0 ? surgeArresters : undefined,
    synchronousMachines: synchronousMachines && synchronousMachines.length > 0 ? synchronousMachines : undefined,
    inductionMachines: inductionMachines && inductionMachines.length > 0 ? inductionMachines : undefined,
    converterBridges: converterBridges && converterBridges.length > 0 ? converterBridges : undefined,
    protectionRelays: protectionRelays && protectionRelays.length > 0 ? protectionRelays : undefined,
    csmfBlocks: csmfBlocks && csmfBlocks.length > 0 ? csmfBlocks : undefined,
    customFortranBlocks: customFortranBlocks && customFortranBlocks.length > 0 ? customFortranBlocks : undefined,
    ...(netlist.pgbChannels && netlist.pgbChannels.length > 0 ? { pgbChannels: netlist.pgbChannels } : {}),
    ...(netlist.graphFrames && netlist.graphFrames.length > 0 ? { graphFrames: netlist.graphFrames } : {}),
    ...(netlist.voltageDependentLoads && netlist.voltageDependentLoads.length > 0
      ? { voltageDependentLoads: netlist.voltageDependentLoads }
      : {}),
  };
}
