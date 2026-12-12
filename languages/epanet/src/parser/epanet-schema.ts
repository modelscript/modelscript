// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Declarative Section Schemas & Incremental TableArena Bridge.
 */

import {
  createLinearCstView,
  defineSections,
  keywordRow,
  opaqueSection,
  parseSectionTimeHours,
  positionalRow,
  sectionField,
  TableArena,
  variadicRow,
} from "@modelscript/dsl";
import type {
  EpanetControl,
  EpanetFlowUnits,
  EpanetHeadLossModel,
  EpanetNetwork,
  EpanetParsedRule,
  EpanetRange,
  EpanetRuleAction,
  EpanetRuleCondition,
  EpanetRuleOperator,
  EpanetValveType,
} from "../types.js";

export const EPANET_SECTIONS = defineSections({
  TITLE: opaqueSection({ affectsTopology: false, description: "Network title" }),
  JUNCTIONS: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("elevation", "f64"),
      sectionField("demand", "f64", { optional: true, default: 0 }),
      sectionField("patternId", "identifier", { optional: true, refSections: ["PATTERNS"] }),
    ],
    { affectsTopology: true, description: "Demand junctions" },
  ),
  RESERVOIRS: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("totalHead", "f64"),
      sectionField("patternId", "identifier", { optional: true, refSections: ["PATTERNS"] }),
    ],
    { affectsTopology: true, description: "Fixed-head reservoirs" },
  ),
  TANKS: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("elevation", "f64"),
      sectionField("initLevel", "f64"),
      sectionField("minLevel", "f64"),
      sectionField("maxLevel", "f64"),
      sectionField("diameter", "f64"),
      sectionField("minVol", "f64", { optional: true, default: 0 }),
      sectionField("volCurveId", "identifier", { optional: true, refSections: ["CURVES"] }),
      sectionField("overflow", "enum", { optional: true, default: "NO", enumValues: ["YES", "NO"] }),
    ],
    { affectsTopology: true, description: "Storage tanks" },
  ),
  PIPES: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("node1", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("node2", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("length", "f64"),
      sectionField("diameter", "f64"),
      sectionField("roughness", "f64"),
      sectionField("minorLoss", "f64", { optional: true, default: 0 }),
      sectionField("status", "enum", {
        optional: true,
        default: "OPEN",
        enumValues: ["OPEN", "CLOSED", "CV"],
        affectsTopology: true,
      }),
    ],
    { affectsTopology: true, description: "Distribution pipes" },
  ),
  PUMPS: keywordRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("node1", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("node2", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
    ],
    {
      HEAD: sectionField("headCurveId", "identifier", { refSections: ["CURVES"] }),
      POWER: sectionField("power", "f64"),
      SPEED: sectionField("speed", "f64"),
      PATTERN: sectionField("patternId", "identifier", { refSections: ["PATTERNS"] }),
    },
    { affectsTopology: true, description: "Booster pumps" },
  ),
  VALVES: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("node1", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("node2", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("diameter", "f64"),
      sectionField("type", "enum", { enumValues: ["PRV", "PSV", "PBV", "FCV", "TCV", "GPV"], affectsTopology: true }),
      sectionField("setting", "string"),
      sectionField("minorLoss", "f64", { optional: true, default: 0 }),
    ],
    { affectsTopology: true, description: "Control valves" },
  ),
  EMITTERS: positionalRow(
    [
      sectionField("nodeId", "identifier", { affectsTopology: false, refSections: ["JUNCTIONS"] }),
      sectionField("flowCoeff", "f64"),
    ],
    { affectsTopology: false, description: "Junction pressure-dependent emitters" },
  ),
  DEMANDS: positionalRow(
    [
      sectionField("nodeId", "identifier", { affectsTopology: false, refSections: ["JUNCTIONS"] }),
      sectionField("baseDemand", "f64"),
      sectionField("patternId", "identifier", { optional: true, refSections: ["PATTERNS"] }),
    ],
    { affectsTopology: false, description: "Multi-category junction demands" },
  ),
  CURVES: positionalRow([sectionField("id", "identifier"), sectionField("x", "f64"), sectionField("y", "f64")], {
    affectsTopology: false,
    description: "Pump, efficiency, volume, and headloss curves",
  }),
  PATTERNS: variadicRow([sectionField("id", "identifier")], sectionField("multiplier", "f64"), {
    affectsTopology: false,
    description: "Time-series multipliers",
  }),
  COORDINATES: positionalRow(
    [
      sectionField("nodeId", "identifier", { refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("x", "f64"),
      sectionField("y", "f64"),
    ],
    { affectsTopology: false, description: "Node plan coordinates" },
  ),
  VERTICES: positionalRow(
    [
      sectionField("linkId", "identifier", { refSections: ["PIPES", "PUMPS", "VALVES"] }),
      sectionField("x", "f64"),
      sectionField("y", "f64"),
    ],
    { affectsTopology: false, description: "Link polyline vertices" },
  ),
  CONTROLS: opaqueSection({ affectsTopology: false }),
  RULES: opaqueSection({ affectsTopology: false }),
  TIMES: opaqueSection({ affectsTopology: false }),
  OPTIONS: opaqueSection({ affectsTopology: false }),
  STATUS: opaqueSection({ affectsTopology: true }),
  ENERGY: opaqueSection({ affectsTopology: false }),
  REACTIONS: opaqueSection({ affectsTopology: false }),
  SOURCES: positionalRow(
    [
      sectionField("nodeId", "identifier", { refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("type", "enum", { enumValues: ["CONCEN", "MASS", "SETPOINT", "FLOWPACED"] }),
      sectionField("strength", "f64"),
      sectionField("patternId", "identifier", { optional: true, refSections: ["PATTERNS"] }),
    ],
    { affectsTopology: false, description: "Water quality sources" },
  ),
  QUALITY: positionalRow(
    [
      sectionField("nodeId", "identifier", { refSections: ["JUNCTIONS", "RESERVOIRS", "TANKS"] }),
      sectionField("initialQuality", "f64"),
    ],
    { affectsTopology: false, description: "Initial node water quality" },
  ),
  MIXING: positionalRow(
    [
      sectionField("tankId", "identifier", { refSections: ["TANKS"] }),
      sectionField("model", "enum", { enumValues: ["MIXED", "2COMP", "FIFO", "LIFO"] }),
      sectionField("fraction", "f64", { optional: true, default: 1.0 }),
    ],
    { affectsTopology: false, description: "Tank mixing models" },
  ),
  TAGS: opaqueSection({ affectsTopology: false }),
  REPORT: opaqueSection({ affectsTopology: false }),
  LEAKAGE: positionalRow(
    [
      sectionField("pipeId", "identifier", { refSections: ["PIPES"] }),
      sectionField("c1", "f64"),
      sectionField("c2", "f64", { optional: true, default: 0.5 }),
    ],
    { affectsTopology: false, description: "EPANET 2.3 FAVAD pipe leakage" },
  ),
});

const networkArenaMap = new WeakMap<object, TableArena>();

/**
 * Returns the backing `TableArena` for an `EpanetNetwork` created via `parseInp()` / `arenaToEpanetNetwork()`,
 * or `undefined` if the network was constructed manually (e.g. from SQLite or GeoJSON).
 */
export function getTableArenaForNetwork(net: EpanetNetwork): TableArena | undefined {
  return networkArenaMap.get(net);
}

/**
 * Creates a lazy `Array<T>`-compatible Proxy over a `TableArena` slab.
 * Avoids allocating N JS objects until/unless individual elements are accessed,
 * while supporting `.length`, `[i]`, `for..of`, `.map()`, `.filter()`, `.forEach()`, `.find()`, etc.
 */
function createLazySlabArray<T>(length: number, getItem: (index: number) => T): T[] {
  const cache = new Array<T | undefined>(length);
  const materializeAll = (): T[] => {
    const arr = new Array<T>(length);
    for (let i = 0; i < length; i++) {
      let item = cache[i];
      if (item === undefined) {
        item = getItem(i);
        cache[i] = item;
      }
      arr[i] = item;
    }
    return arr;
  };

  const target: T[] = [];
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === "length") return length;
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < length; i++) {
            let item = cache[i];
            if (item === undefined) {
              item = getItem(i);
              cache[i] = item;
            }
            yield item;
          }
        };
      }
      if (typeof prop === "string") {
        const idx = Number(prop);
        if (Number.isInteger(idx) && idx >= 0 && idx < length && String(idx) === prop) {
          let item = cache[idx];
          if (item === undefined) {
            item = getItem(idx);
            cache[idx] = item;
          }
          return item;
        }
        if (prop === "toJSON") return materializeAll;
        const arrayMethod = (Array.prototype as unknown as Record<string, unknown>)[prop];
        if (typeof arrayMethod === "function") {
          return (...args: unknown[]) => (arrayMethod as (...a: unknown[]) => unknown).apply(materializeAll(), args);
        }
      }
      return Reflect.get(target, prop);
    },
    has(_t, prop) {
      if (typeof prop === "string") {
        const idx = Number(prop);
        if (Number.isInteger(idx) && idx >= 0 && idx < length) return true;
      }
      return Reflect.has(target, prop);
    },
    ownKeys() {
      const keys: string[] = [];
      for (let i = 0; i < length; i++) keys.push(String(i));
      keys.push("length");
      return keys;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (prop === "length") return { value: length, writable: true, enumerable: false, configurable: false };
      if (typeof prop === "string") {
        const idx = Number(prop);
        if (Number.isInteger(idx) && idx >= 0 && idx < length) {
          let item = cache[idx];
          if (item === undefined) {
            item = getItem(idx);
            cache[idx] = item;
          }
          return { value: item, writable: true, enumerable: true, configurable: true };
        }
      }
      return undefined;
    },
  });
}
/**
 * Decodes an EPANET `.inp` source into a columnar `TableArena` with incremental
 * patching and line-scoped error recovery.
 */
export function parseInpToArena(source: string, wasmTree?: unknown): TableArena {
  const view = wasmTree ? createLinearCstView(wasmTree) : null;
  return TableArena.fromSource(source, EPANET_SECTIONS, view);
}

function makeRange(arena: TableArena, row: number, startOff: number, endOff: number): EpanetRange {
  const lineStart = arena.lineStarts[row] ?? 0;
  return {
    startLine: row + 1,
    startColumn: Math.max(1, startOff - lineStart + 1),
    endLine: row + 1,
    endColumn: Math.max(1, endOff - lineStart + 1),
    startOffset: startOff,
    endOffset: endOff,
  };
}

function parseRuleConditionFromTokens(conjunction: "IF" | "AND" | "OR", tokens: string[]): EpanetRuleCondition | null {
  if (tokens.length < 4) return null;
  const objectType = tokens[0]!.toUpperCase() as EpanetRuleCondition["objectType"];
  let idx = 1;
  let objectId: string | undefined;
  if (objectType !== "SYSTEM") objectId = tokens[idx++];
  const attribute = (tokens[idx++] ?? "").toUpperCase() as EpanetRuleCondition["attribute"];
  const operator = (tokens[idx++] ?? "").toUpperCase() as EpanetRuleOperator;
  const valToken = tokens[idx];
  const extraToken = tokens[idx + 1];
  if (!valToken) return null;

  let value: string | number = valToken;
  if (attribute === "CLOCKTIME" || attribute === "TIME") {
    const u = extraToken?.toUpperCase();
    value = parseSectionTimeHours(valToken, u === "AM" || u === "PM" ? u : undefined);
  } else {
    const num = Number(valToken);
    value = !Number.isNaN(num) && valToken.trim() !== "" ? num : valToken.toUpperCase();
  }
  return { conjunction, objectType, objectId, attribute, operator, value };
}

function parseRuleActionFromTokens(tokens: string[]): EpanetRuleAction | null {
  if (tokens.length < 5) return null;
  const objectType = tokens[0]!.toUpperCase() as EpanetRuleAction["objectType"];
  const objectId = tokens[1]!;
  const attribute = tokens[2]!.toUpperCase() as EpanetRuleAction["attribute"];
  const valToken = tokens[4]!;
  const num = Number(valToken);
  const value: string | number = attribute === "SETTING" && !Number.isNaN(num) ? num : valToken.toUpperCase();
  return { objectType, objectId, attribute, value };
}

/**
 * Materializes an `EpanetNetwork` AST from a columnar `TableArena`.
 * Works seamlessly after `TableArena.fromSource()` or incremental `TableArena.patchEdit()`.
 */
export function arenaToEpanetNetwork(arena: TableArena, filename?: string): EpanetNetwork {
  const net: EpanetNetwork = {
    junctions: [],
    reservoirs: [],
    tanks: [],
    pipes: [],
    pumps: [],
    valves: [],
    curves: [],
    patterns: [],
    emitters: [],
    demands: [],
    coordinates: [],
    vertices: [],
    statusOverrides: [],
    controls: [],
    rules: [],
    parsedRules: [],
    reactions: [],
    sources: [],
    initialQuality: [],
    mixing: [],
    leakage: [],
    options: {
      units: "LPS",
      headloss: "H-W",
      specificGravity: 1.0,
      viscosity: 1.0,
      trials: 40,
      accuracy: 0.001,
      flowChange: 0.0,
      emitterExponent: 0.5,
    },
    filename,
  };

  const titleSlab = arena.slabs.get("TITLE");
  if (titleSlab && titleSlab.rowCount > 0) {
    const parts: string[] = [];
    for (let i = 0; i < titleSlab.rowCount; i++) {
      const sOff = titleSlab.rowStartOffsets[i]!;
      const eOff = titleSlab.rowEndOffsets[i]!;
      const txt = arena.source.slice(sOff, eOff).trim();
      if (txt) parts.push(txt);
    }
    if (parts.length > 0) net.title = parts.join(" ");
  }

  const jSlab = arena.slabs.get("JUNCTIONS");
  if (jSlab && jSlab.rowCount > 0) {
    const ids = jSlab.strCols.get("id")!;
    const elevs = jSlab.f64Cols.get("elevation")!;
    const dems = jSlab.f64Cols.get("demand")!;
    const pats = jSlab.strCols.get("patternId")!;
    net.junctions = createLazySlabArray(jSlab.rowCount, (i) => ({
      id: ids[i]!,
      elevation: elevs[i]!,
      demand: dems[i]!,
      patternId: pats[i] || undefined,
      range: makeRange(arena, jSlab.rowLines[i]!, jSlab.rowStartOffsets[i]!, jSlab.rowEndOffsets[i]!),
    }));
  }

  const rSlab = arena.slabs.get("RESERVOIRS");
  if (rSlab && rSlab.rowCount > 0) {
    const ids = rSlab.strCols.get("id")!;
    const heads = rSlab.f64Cols.get("totalHead")!;
    const pats = rSlab.strCols.get("patternId")!;
    net.reservoirs = createLazySlabArray(rSlab.rowCount, (i) => ({
      id: ids[i]!,
      totalHead: heads[i]!,
      patternId: pats[i] || undefined,
      range: makeRange(arena, rSlab.rowLines[i]!, rSlab.rowStartOffsets[i]!, rSlab.rowEndOffsets[i]!),
    }));
  }

  const tSlab = arena.slabs.get("TANKS");
  if (tSlab && tSlab.rowCount > 0) {
    const ids = tSlab.strCols.get("id")!;
    const elevs = tSlab.f64Cols.get("elevation")!;
    const inits = tSlab.f64Cols.get("initLevel")!;
    const mins = tSlab.f64Cols.get("minLevel")!;
    const maxs = tSlab.f64Cols.get("maxLevel")!;
    const diams = tSlab.f64Cols.get("diameter")!;
    const minVols = tSlab.f64Cols.get("minVol")!;
    const curves = tSlab.strCols.get("volCurveId")!;
    const overflows = tSlab.strCols.get("overflow")!;
    net.tanks = createLazySlabArray(tSlab.rowCount, (i) => ({
      id: ids[i]!,
      elevation: elevs[i]!,
      initLevel: inits[i]!,
      minLevel: mins[i]!,
      maxLevel: maxs[i]!,
      diameter: diams[i]!,
      minVol: minVols[i]!,
      volCurveId: curves[i] || undefined,
      overflow: overflows[i]?.toUpperCase() === "YES",
      range: makeRange(arena, tSlab.rowLines[i]!, tSlab.rowStartOffsets[i]!, tSlab.rowEndOffsets[i]!),
    }));
  }

  const pSlab = arena.slabs.get("PIPES");
  if (pSlab && pSlab.rowCount > 0) {
    const ids = pSlab.strCols.get("id")!;
    const n1s = pSlab.strCols.get("node1")!;
    const n2s = pSlab.strCols.get("node2")!;
    const lens = pSlab.f64Cols.get("length")!;
    const diams = pSlab.f64Cols.get("diameter")!;
    const roughs = pSlab.f64Cols.get("roughness")!;
    const minors = pSlab.f64Cols.get("minorLoss")!;
    const statuses = pSlab.strCols.get("status")!;
    net.pipes = createLazySlabArray(pSlab.rowCount, (i) => {
      const st = statuses[i]!.toUpperCase();
      return {
        id: ids[i]!,
        node1: n1s[i]!,
        node2: n2s[i]!,
        length: lens[i]!,
        diameter: diams[i]!,
        roughness: roughs[i]!,
        minorLoss: minors[i]!,
        status: st === "CLOSED" ? "CLOSED" : st === "CV" ? "CV" : "OPEN",
        range: makeRange(arena, pSlab.rowLines[i]!, pSlab.rowStartOffsets[i]!, pSlab.rowEndOffsets[i]!),
      };
    });
  }

  const puSlab = arena.slabs.get("PUMPS");
  if (puSlab && puSlab.rowCount > 0) {
    const ids = puSlab.strCols.get("id")!;
    const n1s = puSlab.strCols.get("node1")!;
    const n2s = puSlab.strCols.get("node2")!;
    net.pumps = createLazySlabArray(puSlab.rowCount, (i) => {
      const kw = puSlab.keywordBags[i] ?? {};
      return {
        id: ids[i]!,
        node1: n1s[i]!,
        node2: n2s[i]!,
        headCurveId: typeof kw["headCurveId"] === "string" ? kw["headCurveId"] : undefined,
        power: typeof kw["power"] === "number" ? kw["power"] : undefined,
        speed: typeof kw["speed"] === "number" ? kw["speed"] : undefined,
        patternId: typeof kw["patternId"] === "string" ? kw["patternId"] : undefined,
        status: "OPEN",
        range: makeRange(arena, puSlab.rowLines[i]!, puSlab.rowStartOffsets[i]!, puSlab.rowEndOffsets[i]!),
      };
    });
  }

  const vSlab = arena.slabs.get("VALVES");
  if (vSlab && vSlab.rowCount > 0) {
    const ids = vSlab.strCols.get("id")!;
    const n1s = vSlab.strCols.get("node1")!;
    const n2s = vSlab.strCols.get("node2")!;
    const diams = vSlab.f64Cols.get("diameter")!;
    const types = vSlab.strCols.get("type")!;
    const settings = vSlab.strCols.get("setting")!;
    const minors = vSlab.f64Cols.get("minorLoss")!;
    net.valves = createLazySlabArray(vSlab.rowCount, (i) => {
      const vType = (types[i]?.toUpperCase() || "PRV") as EpanetValveType;
      const rawSetting = settings[i] ?? "0";
      const numSetting = Number(rawSetting);
      return {
        id: ids[i]!,
        node1: n1s[i]!,
        node2: n2s[i]!,
        diameter: diams[i]!,
        type: vType,
        setting: Number.isNaN(numSetting) ? 0 : numSetting,
        headlossCurveId: vType === "GPV" && Number.isNaN(numSetting) ? rawSetting : undefined,
        minorLoss: minors[i]!,
        range: makeRange(arena, vSlab.rowLines[i]!, vSlab.rowStartOffsets[i]!, vSlab.rowEndOffsets[i]!),
      };
    });
  }

  const emSlab = arena.slabs.get("EMITTERS");
  if (emSlab && emSlab.rowCount > 0) {
    const nodeIds = emSlab.strCols.get("nodeId")!;
    const coeffs = emSlab.f64Cols.get("flowCoeff")!;
    net.emitters = createLazySlabArray(emSlab.rowCount, (i) => ({
      nodeId: nodeIds[i]!,
      flowCoeff: coeffs[i]!,
      range: makeRange(arena, emSlab.rowLines[i]!, emSlab.rowStartOffsets[i]!, emSlab.rowEndOffsets[i]!),
    }));
  }

  const demSlab = arena.slabs.get("DEMANDS");
  if (demSlab && demSlab.rowCount > 0) {
    const nodeIds = demSlab.strCols.get("nodeId")!;
    const dems = demSlab.f64Cols.get("baseDemand")!;
    const pats = demSlab.strCols.get("patternId")!;
    net.demands = createLazySlabArray(demSlab.rowCount, (i) => ({
      nodeId: nodeIds[i]!,
      baseDemand: dems[i]!,
      patternId: pats[i] || undefined,
      range: makeRange(arena, demSlab.rowLines[i]!, demSlab.rowStartOffsets[i]!, demSlab.rowEndOffsets[i]!),
    }));
  }

  const cSlab = arena.slabs.get("CURVES");
  if (cSlab) {
    const ids = cSlab.strCols.get("id")!;
    const xs = cSlab.f64Cols.get("x")!;
    const ys = cSlab.f64Cols.get("y")!;
    for (let i = 0; i < cSlab.rowCount; i++) {
      const id = ids[i]!;
      if (!id) continue;
      const existing = net.curves.find((c) => c.id === id);
      if (existing) existing.points.push({ x: xs[i]!, y: ys[i]! });
      else {
        net.curves.push({
          id,
          points: [{ x: xs[i]!, y: ys[i]! }],
          range: makeRange(arena, cSlab.rowLines[i]!, cSlab.rowStartOffsets[i]!, cSlab.rowEndOffsets[i]!),
        });
      }
    }
  }

  const patSlab = arena.slabs.get("PATTERNS");
  if (patSlab) {
    const ids = patSlab.strCols.get("id")!;
    for (let i = 0; i < patSlab.rowCount; i++) {
      const id = ids[i]!;
      if (!id) continue;
      const mults = (patSlab.restRows[i] ?? []).filter((v): v is number => typeof v === "number");
      const existing = net.patterns.find((p) => p.id === id);
      if (existing) existing.multipliers.push(...mults);
      else {
        net.patterns.push({
          id,
          multipliers: [...mults],
          range: makeRange(arena, patSlab.rowLines[i]!, patSlab.rowStartOffsets[i]!, patSlab.rowEndOffsets[i]!),
        });
      }
    }
  }

  const coordSlab = arena.slabs.get("COORDINATES");
  if (coordSlab) {
    const ids = coordSlab.strCols.get("nodeId")!;
    const xs = coordSlab.f64Cols.get("x")!;
    const ys = coordSlab.f64Cols.get("y")!;
    for (let i = 0; i < coordSlab.rowCount; i++) {
      if (!ids[i]) continue;
      net.coordinates!.push({
        nodeId: ids[i]!,
        x: xs[i]!,
        y: ys[i]!,
        range: makeRange(arena, coordSlab.rowLines[i]!, coordSlab.rowStartOffsets[i]!, coordSlab.rowEndOffsets[i]!),
      });
    }
  }

  const vertSlab = arena.slabs.get("VERTICES");
  if (vertSlab) {
    const ids = vertSlab.strCols.get("linkId")!;
    const xs = vertSlab.f64Cols.get("x")!;
    const ys = vertSlab.f64Cols.get("y")!;
    for (let i = 0; i < vertSlab.rowCount; i++) {
      if (!ids[i]) continue;
      net.vertices!.push({
        linkId: ids[i]!,
        x: xs[i]!,
        y: ys[i]!,
        range: makeRange(arena, vertSlab.rowLines[i]!, vertSlab.rowStartOffsets[i]!, vertSlab.rowEndOffsets[i]!),
      });
    }
  }

  // Opaque control/option sections
  const ctrlSlab = arena.slabs.get("CONTROLS");
  if (ctrlSlab) {
    for (let i = 0; i < ctrlSlab.rowCount; i++) {
      const tokens = arena.source
        .slice(ctrlSlab.rowStartOffsets[i]!, ctrlSlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      if (tokens[0]?.toUpperCase() === "LINK" && tokens.length >= 3) {
        const linkId = tokens[1]!;
        const status = tokens[2]!.toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
        let conditionType: EpanetControl["conditionType"] = "NODE_HEAD";
        let nodeId: string | undefined;
        let operator: "ABOVE" | "BELOW" | undefined;
        let value = 0;
        if (tokens[3]?.toUpperCase() === "IF" && tokens[4]?.toUpperCase() === "NODE" && tokens.length >= 8) {
          nodeId = tokens[5]!;
          operator = tokens[6]!.toUpperCase() === "BELOW" ? "BELOW" : "ABOVE";
          value = parseFloat(tokens[7]!) || 0;
          conditionType = "TANK_LEVEL";
        } else if (tokens[3]?.toUpperCase() === "AT" && tokens[4]?.toUpperCase() === "TIME") {
          conditionType = "TIME";
          value = parseFloat(tokens[5]!) || 0;
        }
        net.controls!.push({
          linkId,
          status,
          conditionType,
          nodeId,
          operator,
          value,
          range: makeRange(arena, ctrlSlab.rowLines[i]!, ctrlSlab.rowStartOffsets[i]!, ctrlSlab.rowEndOffsets[i]!),
        });
      }
    }
  }

  const ruleSlab = arena.slabs.get("RULES");
  if (ruleSlab) {
    let activeRule: EpanetParsedRule | null = null;
    let branch: "IF" | "THEN" | "ELSE" = "IF";
    for (let i = 0; i < ruleSlab.rowCount; i++) {
      const tokens = arena.source
        .slice(ruleSlab.rowStartOffsets[i]!, ruleSlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      const kw = tokens[0]?.toUpperCase();
      const range = makeRange(arena, ruleSlab.rowLines[i]!, ruleSlab.rowStartOffsets[i]!, ruleSlab.rowEndOffsets[i]!);
      if (kw === "RULE") {
        const ruleId = tokens[1] ?? `Rule_${net.rules!.length + 1}`;
        activeRule = { id: ruleId, priority: 0, conditions: [], thenActions: [], elseActions: [], range };
        branch = "IF";
        net.parsedRules!.push(activeRule);
        net.rules!.push({ id: ruleId, condition: tokens.slice(1).join(" "), action: "", range });
      } else if (activeRule) {
        if (kw === "IF" || kw === "AND" || kw === "OR") {
          if (branch === "IF") {
            const c = parseRuleConditionFromTokens(kw, tokens.slice(1));
            if (c) activeRule.conditions.push(c);
          } else {
            const a = parseRuleActionFromTokens(tokens.slice(1));
            if (a) (branch === "THEN" ? activeRule.thenActions : activeRule.elseActions).push(a);
          }
        } else if (kw === "THEN") {
          branch = "THEN";
          const a = parseRuleActionFromTokens(tokens.slice(1));
          if (a) activeRule.thenActions.push(a);
        } else if (kw === "ELSE") {
          branch = "ELSE";
          const a = parseRuleActionFromTokens(tokens.slice(1));
          if (a) activeRule.elseActions.push(a);
        } else if (kw === "PRIORITY" && tokens[1]) {
          activeRule.priority = parseFloat(tokens[1]) || 0;
        }
      }
    }
  }

  const timeSlab = arena.slabs.get("TIMES");
  if (timeSlab) {
    for (let i = 0; i < timeSlab.rowCount; i++) {
      const tokens = arena.source
        .slice(timeSlab.rowStartOffsets[i]!, timeSlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      const key = tokens[0]?.toUpperCase();
      if (key === "DURATION" && tokens[1]) {
        net.options.durationHours = parseSectionTimeHours(tokens[1], tokens[2]) || 24;
      } else if (key === "HYDRAULIC" && tokens[1]?.toUpperCase() === "TIMESTEP" && tokens[2]) {
        net.options.hydraulicStepHours = parseSectionTimeHours(tokens[2], tokens[3]) || 1;
      } else if (key === "PATTERN" && tokens[1]?.toUpperCase() === "TIMESTEP" && tokens[2]) {
        net.options.patternStepHours = parseSectionTimeHours(tokens[2], tokens[3]) || 1;
      } else if (key === "PATTERN" && tokens[1]?.toUpperCase() === "START" && tokens[2]) {
        net.options.patternStartHours = parseSectionTimeHours(tokens[2], tokens[3]) || 0;
      } else if (key === "START" && tokens[1]?.toUpperCase() === "CLOCKTIME" && tokens[2]) {
        net.options.startClockTimeHours = parseSectionTimeHours(tokens[2], tokens[3]) || 0;
      } else if (key === "REPORT" && tokens[1]?.toUpperCase() === "TIMESTEP" && tokens[2]) {
        net.options.reportStepHours = parseSectionTimeHours(tokens[2], tokens[3]) || 1;
      }
    }
  }

  const optSlab = arena.slabs.get("OPTIONS");
  if (optSlab) {
    for (let i = 0; i < optSlab.rowCount; i++) {
      const tokens = arena.source
        .slice(optSlab.rowStartOffsets[i]!, optSlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      const key = tokens[0]?.toUpperCase();
      const val = tokens[1];
      if (key === "UNITS" && val) net.options.units = val.toUpperCase() as EpanetFlowUnits;
      else if (key === "HEADLOSS" && val) net.options.headloss = val.toUpperCase() as EpanetHeadLossModel;
      else if (key === "ACCURACY" && val) net.options.accuracy = parseFloat(val) || 0.001;
      else if (key === "TRIALS" && val) net.options.trials = parseInt(val, 10) || 40;
      else if (key === "SPECIFIC" && tokens[1]?.toUpperCase() === "GRAVITY" && tokens[2]) {
        net.options.specificGravity = parseFloat(tokens[2]) || 1.0;
      } else if (key === "VISCOSITY" && val) net.options.viscosity = parseFloat(val) || 1.0;
      else if (key === "UNBALANCED" && val) {
        net.options.unbalanced = val.toUpperCase() === "CONTINUE" ? "CONTINUE" : "STOP";
      } else if (key === "CHECKFREQ" && val) net.options.checkFreq = parseInt(val, 10) || 2;
      else if (key === "MAXCHECK" && val) net.options.maxCheck = parseInt(val, 10) || 10;
      else if (key === "DAMPLIMIT" && val) net.options.dampLimit = parseFloat(val) || 0;
      else if (key === "EMITTER" && tokens[1]?.toUpperCase() === "EXPONENT" && tokens[2]) {
        net.options.emitterExponent = parseFloat(tokens[2]) || 0.5;
      } else if (key === "DEMAND" && tokens[1]?.toUpperCase() === "MODEL" && tokens[2]) {
        net.options.demandModel = tokens[2].toUpperCase() === "PDD" ? "PDD" : "DDA";
      } else if (key === "MINIMUM" && tokens[1]?.toUpperCase() === "PRESSURE" && tokens[2]) {
        net.options.pddMinPressure = parseFloat(tokens[2]) || 0;
      } else if (key === "REQUIRED" && tokens[1]?.toUpperCase() === "PRESSURE" && tokens[2]) {
        net.options.pddReqPressure = parseFloat(tokens[2]) || 20;
      } else if (key === "PRESSURE" && tokens[1]?.toUpperCase() === "EXPONENT" && tokens[2]) {
        net.options.pddPressureExponent = parseFloat(tokens[2]) || 0.5;
      }
    }
  }

  const stSlab = arena.slabs.get("STATUS");
  if (stSlab) {
    for (let i = 0; i < stSlab.rowCount; i++) {
      const tokens = arena.source
        .slice(stSlab.rowStartOffsets[i]!, stSlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      const linkId = tokens[0];
      const rawVal = tokens[1] ?? "";
      if (!linkId || !rawVal) continue;
      const upper = rawVal.toUpperCase();
      const key = linkId.toLowerCase();
      if (upper === "OPEN" || upper === "CLOSED") {
        net.statusOverrides!.push({ linkId, status: upper });
        const pipe = net.pipes.find((p) => p.id.toLowerCase() === key);
        if (pipe) pipe.status = upper;
        const pump = net.pumps.find((p) => p.id.toLowerCase() === key);
        if (pump) pump.status = upper;
        const valve = net.valves.find((v) => v.id.toLowerCase() === key);
        if (valve) valve.status = upper;
      } else {
        const setting = parseFloat(rawVal);
        if (!Number.isNaN(setting)) {
          net.statusOverrides!.push({ linkId, setting });
          const pump = net.pumps.find((p) => p.id.toLowerCase() === key);
          if (pump) pump.speed = setting;
          const valve = net.valves.find((v) => v.id.toLowerCase() === key);
          if (valve) valve.setting = setting;
        }
      }
    }
  }

  const srcSlab = arena.slabs.get("SOURCES");
  if (srcSlab && srcSlab.rowCount > 0) {
    const nodeIds = srcSlab.strCols.get("nodeId")!;
    const types = srcSlab.strCols.get("type")!;
    const strengths = srcSlab.f64Cols.get("strength")!;
    const pats = srcSlab.strCols.get("patternId")!;
    for (let i = 0; i < srcSlab.rowCount; i++) {
      if (!nodeIds[i]) continue;
      net.sources!.push({
        nodeId: nodeIds[i]!,
        type: (types[i]!.toUpperCase() || "CONCEN") as "CONCEN" | "MASS" | "SETPOINT" | "FLOWPACED",
        strength: strengths[i]!,
        patternId: pats[i] || undefined,
      });
    }
  }

  const qualSlab = arena.slabs.get("QUALITY");
  if (qualSlab && qualSlab.rowCount > 0) {
    const nodeIds = qualSlab.strCols.get("nodeId")!;
    const vals = qualSlab.f64Cols.get("initialQuality")!;
    for (let i = 0; i < qualSlab.rowCount; i++) {
      if (!nodeIds[i]) continue;
      net.initialQuality!.push({ nodeId: nodeIds[i]!, initialQuality: vals[i]! });
    }
  }

  const mixSlab = arena.slabs.get("MIXING");
  if (mixSlab && mixSlab.rowCount > 0) {
    const tankIds = mixSlab.strCols.get("tankId")!;
    const models = mixSlab.strCols.get("model")!;
    const fracs = mixSlab.f64Cols.get("fraction")!;
    for (let i = 0; i < mixSlab.rowCount; i++) {
      if (!tankIds[i]) continue;
      net.mixing!.push({
        tankId: tankIds[i]!,
        model: (models[i]!.toUpperCase() || "MIXED") as "MIXED" | "2COMP" | "FIFO" | "LIFO",
        fraction: fracs[i]!,
      });
    }
  }

  const reactSlab = arena.slabs.get("REACTIONS");
  if (reactSlab) {
    for (let i = 0; i < reactSlab.rowCount; i++) {
      const tokens = arena.source
        .slice(reactSlab.rowStartOffsets[i]!, reactSlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      const kind = tokens[0]?.toUpperCase();
      if ((kind === "BULK" || kind === "WALL" || kind === "TANK" || kind === "ORDER") && tokens.length >= 3) {
        net.reactions!.push({ kind, targetId: tokens[1]!, value: parseFloat(tokens[2]!) || 0 });
      }
    }
  }

  const energySlab = arena.slabs.get("ENERGY");
  if (energySlab) {
    net.energy ??= {};
    for (let i = 0; i < energySlab.rowCount; i++) {
      const tokens = arena.source
        .slice(energySlab.rowStartOffsets[i]!, energySlab.rowEndOffsets[i]!)
        .split(";")[0]!
        .trim()
        .split(/\s+/);
      const k0 = tokens[0]?.toUpperCase();
      const k1 = tokens[1]?.toUpperCase();
      if (k0 === "GLOBAL" && k1 === "EFFICIENCY" && tokens[2]) {
        net.energy.globalEfficiency = parseFloat(tokens[2]) || 75;
      } else if (k0 === "GLOBAL" && k1 === "PRICE" && tokens[2]) {
        net.energy.globalPrice = parseFloat(tokens[2]) || 0;
      } else if (k0 === "DEMAND" && k1 === "CHARGE" && tokens[2]) {
        net.energy.demandCharge = parseFloat(tokens[2]) || 0;
      } else if (k0 === "PUMP" && tokens[1] && k1 !== undefined) {
        const sub = tokens[2]?.toUpperCase();
        if (sub === "EFFICIENCY" && tokens[3]) {
          net.energy.pumpEfficiencies ??= {};
          net.energy.pumpEfficiencies[tokens[1]!] = tokens[3]!;
        } else if (sub === "PRICE" && tokens[3]) {
          net.energy.pumpPrices ??= {};
          net.energy.pumpPrices[tokens[1]!] = parseFloat(tokens[3]!) || 0;
        }
      }
    }
  }

  const leakSlab = arena.slabs.get("LEAKAGE");
  if (leakSlab && leakSlab.rowCount > 0) {
    const pIds = leakSlab.strCols.get("pipeId")!;
    const c1s = leakSlab.f64Cols.get("c1")!;
    const c2s = leakSlab.f64Cols.get("c2")!;
    for (let i = 0; i < leakSlab.rowCount; i++) {
      if (!pIds[i]) continue;
      net.leakage!.push({
        pipeId: pIds[i]!,
        c1: c1s[i]!,
        c2: c2s[i]!,
        range: makeRange(arena, leakSlab.rowLines[i]!, leakSlab.rowStartOffsets[i]!, leakSlab.rowEndOffsets[i]!),
      });
    }
  }

  networkArenaMap.set(net, arena);
  return net;
}
