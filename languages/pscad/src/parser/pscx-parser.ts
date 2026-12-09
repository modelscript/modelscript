// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fast PSCAD .pscx / .pslx / .pswx / .psmx XML Parser.
 *
 * Parses PSCAD project files into typed PscxProject structures,
 * preserving schematic coordinates, component definitions, parameters,
 * source line/column locations, and electrical connectivity.
 */

import { type XmlAttribute, type XmlElement } from "@modelscript/dsl/xml";
import { EXTRA_MASTER_PORT_LAYOUTS } from "../catalog/master-port-layouts.js";
import { readDefinitionForm } from "../model/definition-form.js";
import { buildProjectModel, type ExternalDefinitions, type ModelDefinition } from "../model/pscad-model.js";
import { refineModulePorts } from "../model/refine-ports.js";
import { registeredExternalDefinitions } from "../model/workspace-registry.js";
import { parseChecksSegment, parseFlyBySegment, parseScriptElement } from "../script/script-parser.js";
import type {
  Point2D,
  PortKind,
  PscadCheckRule,
  PscadFlyByDoc,
  PscadGraphFrame,
  PscadScriptSegment,
  PscxBus,
  PscxDefinitionGraphic,
  PscxLine,
  PscxModule,
  PscxPort,
  PscxProject,
  PscxProjectSettings,
  PscxSticky,
  PswxDependency,
  PswxProjectEntry,
  PswxWorkspace,
} from "../types.js";
import {
  parseCableDefnElement,
  parseTLineDefnElement,
  type PscxCableDefn,
  type PscxTLineDefn,
} from "./tline-cable-parser.js";
import { parsePscadXmlDocument } from "./wasm-loader.js";

/**
 * Built-in port catalog for standard PSCAD Master Library components
 * when inline <port> tags are not embedded in the .pscx instance.
 */
const MASTER_LIBRARY_PORTS: Record<string, { name: string; kind: PortKind; dim: number; x: number; y: number }[]> = {
  source_3p: [{ name: "out", kind: "electrical", dim: 3, x: 20, y: 0 }],
  source3: [{ name: "N", kind: "electrical", dim: 3, x: 36, y: 0 }],
  source_3: [{ name: "N", kind: "electrical", dim: 3, x: 36, y: 0 }],
  source_1: [{ name: "N", kind: "electrical", dim: 1, x: 36, y: 0 }],
  "xfmr-3p": [
    { name: "P", kind: "electrical", dim: 3, x: -30, y: 0 },
    { name: "S", kind: "electrical", dim: 3, x: 30, y: 0 },
  ],
  "xfmr-3p2w": [
    { name: "N1", kind: "electrical", dim: 3, x: -54, y: 0 },
    { name: "N2", kind: "electrical", dim: 3, x: 36, y: 0 },
  ],
  tline_3p: [
    { name: "in", kind: "electrical", dim: 3, x: -40, y: 0 },
    { name: "out", kind: "electrical", dim: 3, x: 40, y: 0 },
  ],
  tline: [
    { name: "in", kind: "electrical", dim: 3, x: -36, y: 0 },
    { name: "out", kind: "electrical", dim: 3, x: 36, y: 0 },
  ],
  cable: [
    { name: "in", kind: "electrical", dim: 3, x: -36, y: 0 },
    { name: "out", kind: "electrical", dim: 3, x: 36, y: 0 },
  ],
  resistor: [
    { name: "p1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "p2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  inductor: [
    { name: "p1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "p2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  capacitor: [
    { name: "p1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "p2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  rlc: [
    { name: "p1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "p2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  breaker: [
    { name: "N1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "N2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  breaker3: [
    { name: "N1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "N2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  switch: [
    { name: "N1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "N2", kind: "electrical", dim: 3, x: 18, y: 0 },
  ],
  inverter_fmu: [{ name: "term", kind: "electrical", dim: 3, x: -20, y: 0 }],
  fmu: [{ name: "term", kind: "electrical", dim: 3, x: -20, y: 0 }],
  ibr: [{ name: "term", kind: "electrical", dim: 3, x: -20, y: 0 }],
  arrester: [{ name: "p1", kind: "electrical", dim: 3, x: 0, y: -18 }],
  mov: [{ name: "p1", kind: "electrical", dim: 3, x: 0, y: -18 }],
  sync_machine: [{ name: "term", kind: "electrical", dim: 3, x: 36, y: 0 }],
  ind_machine: [{ name: "term", kind: "electrical", dim: 3, x: 36, y: 0 }],
  induction_machine: [{ name: "term", kind: "electrical", dim: 3, x: 36, y: 0 }],
  dfig: [{ name: "term", kind: "electrical", dim: 3, x: 36, y: 0 }],
  tpflt: [{ name: "N", kind: "electrical", dim: 3, x: 0, y: -18 }],
  fault: [{ name: "N", kind: "electrical", dim: 3, x: 0, y: -18 }],
  vsc_pwm: [{ name: "ac", kind: "electrical", dim: 3, x: -36, y: 0 }],
  lcc_6pulse: [{ name: "ac", kind: "electrical", dim: 3, x: -36, y: 0 }],
  mmc_thevenin: [{ name: "ac", kind: "electrical", dim: 3, x: -36, y: 0 }],
  mmc: [{ name: "ac", kind: "electrical", dim: 3, x: -36, y: 0 }],
  ground: [{ name: "GND", kind: "electrical", dim: 3, x: 0, y: -18 }],
  const: [{ name: "out", kind: "signal", dim: 1, x: 18, y: 0 }],
  gain: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  pi_ctlr: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  zpi_ctlr: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  pi: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  realpole: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  lag: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  leadlag: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  limit: [
    { name: "in", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  sum: [
    { name: "in1", kind: "signal", dim: 1, x: -18, y: 0 },
    { name: "in2", kind: "signal", dim: 1, x: 0, y: 18 },
    { name: "out", kind: "signal", dim: 1, x: 18, y: 0 },
  ],
  compar: [
    { name: "in1", kind: "signal", dim: 1, x: 0, y: 0 },
    { name: "in2", kind: "signal", dim: 1, x: 0, y: 36 },
    { name: "out", kind: "signal", dim: 1, x: 72, y: 0 },
  ],
  pgb: [{ name: "in", kind: "signal", dim: 1, x: -18, y: 0 }],
  datalabel: [{ name: "port", kind: "signal", dim: 1, x: 0, y: 0 }],
  xnode: [{ name: "port", kind: "electrical", dim: 3, x: 0, y: 0 }],
  pin: [{ name: "port", kind: "electrical", dim: 3, x: 0, y: 0 }],
  load: [{ name: "N", kind: "electrical", dim: 3, x: 0, y: -18 }],
  fixed_load: [{ name: "N", kind: "electrical", dim: 3, x: 0, y: -18 }],
  // Offsets derived from wire-end statistics of real PSCAD 5 projects (not vendor documentation).
  voltmeter: [
    { name: "N1", kind: "electrical", dim: 3, x: 0, y: 0 },
    { name: "out", kind: "signal", dim: 1, x: 0, y: 36 },
  ],
  ammeter: [
    { name: "N1", kind: "electrical", dim: 3, x: 0, y: 0 },
    { name: "N2", kind: "electrical", dim: 3, x: 36, y: 0 },
  ],
  multimeter: [
    { name: "N1", kind: "electrical", dim: 3, x: -18, y: 0 },
    { name: "N2", kind: "electrical", dim: 3, x: 18, y: 0 },
    { name: "P", kind: "signal", dim: 1, x: 0, y: -18 },
    { name: "Q", kind: "signal", dim: 1, x: 0, y: 18 },
  ],
};

/**
 * Precomputes 0-indexed line start offsets for O(log N) line/column lookup.
 */
function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * Converts a character offset to 1-indexed { line, column }.
 */
function offsetToLineCol(lineStarts: number[], offset: number): { line: number; column: number } {
  if (lineStarts.length === 0) return { line: 1, column: 1 };
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (lineStarts[mid]! <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIdx = Math.max(0, low - 1);
  return {
    line: lineIdx + 1,
    column: offset - lineStarts[lineIdx]! + 1,
  };
}

/**
 * Parses point string e.g. "[150, 240]" or "150, 240".
 */
function parsePoint(val?: string | null): Point2D {
  if (!val) return { x: 0, y: 0 };
  const cleaned = val.replace(/[[\]()]/g, "").trim();
  const parts = cleaned.split(/[\s,]+/).map(Number);
  return {
    x: isNaN(parts[0]!) ? 0 : parts[0]!,
    y: isNaN(parts[1]!) ? 0 : parts[1]!,
  };
}

/**
 * Parses a parameter value, converting strictly valid numeric strings to numbers
 * while keeping alphanumeric strings (like "3Phase_Gen") intact.
 */
function parseParamValue(raw: string): string | number {
  const trimmed = raw.trim();
  if (trimmed === "") return raw;
  const num = Number(trimmed);
  return !isNaN(num) ? num : raw;
}

function attr(el: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  return el.attributes.find((a) => a.name.toLowerCase() === lower)?.value;
}

function attrObj(el: XmlElement, name: string): XmlAttribute | undefined {
  const lower = name.toLowerCase();
  return el.attributes.find((a) => a.name.toLowerCase() === lower);
}

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

interface CachedSubModuleEntry {
  sliceText: string;
  baseStartOffset: number;
  baseLine: number;
  mod: PscxModule;
}

const MAX_SUBMODULE_CACHE_ENTRIES = 256;
const subModuleIncrementalCache = new Map<string, CachedSubModuleEntry>();
let subModuleCacheHits = 0;
let subModuleCacheMisses = 0;

/** Returns incremental per-definition cache hit/miss counters for benchmarking and diagnostics. */
export function getPscxIncrementalCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: subModuleCacheHits, misses: subModuleCacheMisses, size: subModuleIncrementalCache.size };
}

/** Clears the incremental `<definition>` module parse cache. */
export function clearPscxIncrementalCache(): void {
  subModuleIncrementalCache.clear();
  subModuleCacheHits = 0;
  subModuleCacheMisses = 0;
}

function cloneAndShiftModule(entry: CachedSubModuleEntry, newStartOffset: number, newBaseLine: number): PscxModule {
  const deltaOff = newStartOffset - entry.baseStartOffset;
  const deltaLine = newBaseLine - entry.baseLine;
  const shiftRange = (r: { startOffset: number; endOffset: number } | undefined) =>
    r ? { startOffset: r.startOffset + deltaOff, endOffset: r.endOffset + deltaOff } : undefined;
  return {
    ...entry.mod,
    components: entry.mod.components.map((c) => {
      let shiftedParamLocs: Record<string, { line: number; column: number }> | undefined;
      if (c.paramLocations) {
        shiftedParamLocs = {};
        for (const [k, loc] of Object.entries(c.paramLocations)) {
          shiftedParamLocs[k] = { line: loc.line + deltaLine, column: loc.column };
        }
      }
      return {
        ...c,
        parameters: { ...c.parameters },
        paramLocations: shiftedParamLocs,
        ports: c.ports.map((p) => ({ ...p, position: { ...p.position } })),
        line: c.line !== undefined ? c.line + deltaLine : undefined,
        sourceRange: shiftRange(c.sourceRange),
      };
    }),
    buses: entry.mod.buses.map((b) => ({
      ...b,
      line: b.line !== undefined ? b.line + deltaLine : undefined,
      sourceRange: shiftRange(b.sourceRange),
    })),
    wires: entry.mod.wires.map((w) => ({
      ...w,
      vertices: w.vertices.map((v) => ({ ...v })),
      connectedPortIds: [...w.connectedPortIds],
      line: w.line !== undefined ? w.line + deltaLine : undefined,
      sourceRange: shiftRange(w.sourceRange),
    })),
    stickies: entry.mod.stickies ? entry.mod.stickies.map((s) => ({ ...s, position: { ...s.position } })) : undefined,
    lines: entry.mod.lines ? entry.mod.lines.map((l) => ({ ...l, sourceRange: shiftRange(l.sourceRange) })) : undefined,
    junctions: entry.mod.junctions ? entry.mod.junctions.map((j) => ({ ...j })) : undefined,
    wirelessNets: entry.mod.wirelessNets
      ? Object.fromEntries(Object.entries(entry.mod.wirelessNets).map(([k, v]) => [k, [...v]]))
      : undefined,
    parameterDefaults: entry.mod.parameterDefaults ? { ...entry.mod.parameterDefaults } : undefined,
  };
}

/**
 * Parses a PSCAD project using the DSL-generated lossless XML CST (@modelscript/dsl/xml).
 * When `options.headless` is true, skips line/column offset indexing, SVG/graphics string
 * slicing, and FlyBy/Check documentation parsing for fast simulation netlist lowering.
 */
export function parsePscxCst(
  xmlContent: string,
  options?: { external?: ExternalDefinitions; headless?: boolean; cstTree?: { rootNode?: unknown } | null },
): PscxProject {
  const doc = parsePscadXmlDocument(xmlContent, options?.cstTree);
  if (!doc.root) {
    throw new Error("PSCAD XML has no root element");
  }

  const isHeadless = Boolean(options?.headless);

  let modelDefs: Map<string, ModelDefinition> | undefined;
  if (!isHeadless || xmlContent.includes("UserCmpDefn")) {
    try {
      modelDefs = buildProjectModel(xmlContent, options?.external ?? registeredExternalDefinitions(), doc).definitions;
    } catch {
      modelDefs = undefined;
    }
  }

  const lineStarts = isHeadless ? [] : computeLineStarts(xmlContent);
  const settings: PscxProjectSettings = {
    timeStepUs: 50.0,
    durationSec: 1.0,
    startType: "flat",
    frequencyHz: 60.0,
  };

  const rootEl = doc.root;
  const projectName = attr(rootEl, "name") ?? "Untitled";
  const version = attr(rootEl, "version") ?? "5.0";
  const targetOrType = attr(rootEl, "type") || attr(rootEl, "target") || "";
  const projectType: "case" | "library" = targetOrType.toLowerCase().includes("library") ? "library" : "case";
  const linkedLibraries: string[] = [];
  const seenLibraries = new Set<string>();

  // Traverse all elements for filepath attributes
  function collectFilepaths(el: XmlElement) {
    const fp = attr(el, "filepath");
    if (fp && !seenLibraries.has(fp)) {
      seenLibraries.add(fp);
      linkedLibraries.push(fp);
    }
    for (const c of el.children) collectFilepaths(c);
  }
  collectFilepaths(rootEl);

  // Settings
  function collectSettingsParams(el: XmlElement): XmlElement[] {
    const lower = el.name.toLowerCase();
    if (lower === "paramlist" && attr(el, "name")?.toLowerCase() === "settings") {
      return el.children.filter((c) => c.name.toLowerCase() === "param");
    }
    for (const c of el.children) {
      const res = collectSettingsParams(c);
      if (res.length > 0) return res;
    }
    return [];
  }

  let settingParams = collectSettingsParams(rootEl);
  if (settingParams.length === 0) {
    settingParams = rootEl.children.filter((c) => c.name.toLowerCase() === "param");
  }
  const settingParamSet = new Set<XmlElement>(settingParams);

  for (const p of settingParams) {
    const nameAttr = attr(p, "name");
    const valAttr = attr(p, "value") ?? p.text.trim();
    if (!nameAttr || valAttr === undefined) continue;

    const lowerName = nameAttr.toLowerCase();
    if (lowerName === "time_step" || lowerName === "timestep") {
      const parsed = parseFloat(valAttr);
      if (!isNaN(parsed) && parsed > 0) settings.timeStepUs = parsed;
    } else if (lowerName === "sample_step" || lowerName === "plot_step" || lowerName === "plotstep") {
      const parsed = parseFloat(valAttr);
      if (!isNaN(parsed) && parsed > 0) settings.plotStepUs = parsed;
    } else if (lowerName === "time_duration" || lowerName === "duration") {
      const parsed = parseFloat(valAttr);
      if (!isNaN(parsed) && parsed > 0) settings.durationSec = parsed;
    } else if (lowerName === "f_base" || lowerName === "frequency" || lowerName === "freq") {
      const parsed = parseFloat(valAttr);
      if (!isNaN(parsed) && parsed > 0) settings.frequencyHz = parsed;
    } else if (lowerName === "start_type" || lowerName === "starttype") {
      settings.startType = valAttr === "1" ? "snapshot" : "flat";
    } else if (lowerName === "startup_filename" && valAttr) {
      settings.snapshotFile = valAttr;
    } else if (lowerName === "cda" || lowerName === "enable_cda" || lowerName === "chatter_elimination") {
      settings.enableCda = valAttr === "1" || valAttr.toLowerCase() === "true";
    }
  }

  // Find all definitions
  const definitionPorts = new Map<string, PscxPort[]>();
  const projectDefinitions = new Map<string, PscxDefinitionGraphic>();
  const tlineDefinitions = new Map<string, PscxTLineDefn>();
  const cableDefinitions = new Map<string, PscxCableDefn>();
  const excludedElements = new Set<XmlElement>();
  const subModuleDefs: { name: string; element: XmlElement }[] = [];
  const rawProjectXml: string[] = [];
  const rawDefinitionsXml: string[] = [];
  const globalSubstitutions: Record<string, string> = {};
  const projectDisabledLayers = new Set<string>();

  const collectDisabledLayers = (containerEl: XmlElement, target: Set<string>): void => {
    for (const child of containerEl.children) {
      if (child.name.toLowerCase() !== "layers") continue;
      for (const lEl of child.children) {
        if (lEl.name.toLowerCase() !== "layer") continue;
        const lName = (attr(lEl, "name") ?? attr(lEl, "id") ?? "").trim();
        if (!lName) continue;
        const state = (attr(lEl, "state") ?? "").trim().toLowerCase();
        const disAttr = (attr(lEl, "disable") ?? attr(lEl, "disabled") ?? "").trim().toLowerCase();
        const enAttr = (attr(lEl, "enabled") ?? attr(lEl, "enable") ?? "").trim().toLowerCase();
        const isDisabled =
          state === "disabled" ||
          state === "off" ||
          disAttr === "true" ||
          disAttr === "1" ||
          enAttr === "false" ||
          enAttr === "0";
        if (isDisabled) target.add(lName.toLowerCase());
      }
    }
  };
  collectDisabledLayers(rootEl, projectDisabledLayers);

  for (const ch of rootEl.children) {
    if (ch.name.toLowerCase() !== "globalsubstitutions") continue;
    let activeSetName = "";
    const subDefaults: Record<string, string> = {};
    const valueSets = new Map<string, Record<string, string>>();
    for (const gChild of ch.children) {
      const gt = gChild.name.toLowerCase();
      if (gt === "paramlist") {
        for (const p of gChild.children) {
          if (p.name.toLowerCase() === "param" && attr(p, "name")?.toLowerCase() === "current") {
            activeSetName = (attr(p, "value") ?? p.text).trim();
          }
        }
      } else if (gt === "param") {
        const pName = attr(gChild, "name")?.trim();
        const pVal = attr(gChild, "value") ?? gChild.text.trim();
        if (pName && pVal !== undefined && pName.toLowerCase() !== "current") {
          globalSubstitutions[pName] = String(pVal);
        }
      } else if (gt === "sub") {
        const sName = attr(gChild, "name")?.trim();
        const sVal = attr(gChild, "value") ?? attr(gChild, "default");
        if (sName && sVal !== undefined) globalSubstitutions[sName] = sVal;
      } else if (gt === "list") {
        const listCid = (attr(gChild, "classid") ?? "").toLowerCase();
        if (listCid === "sub") {
          for (const subEl of gChild.children) {
            const sName = attr(subEl, "name")?.trim();
            const sVal = attr(subEl, "value") ?? attr(subEl, "default");
            if (sName && sVal !== undefined) subDefaults[sName] = sVal;
          }
        } else if (listCid === "valueset") {
          for (const vsEl of gChild.children) {
            const vsName = (attr(vsEl, "name") ?? "").trim();
            const vsMap: Record<string, string> = {};
            for (const p of vsEl.children) {
              if (p.name.toLowerCase() === "param") {
                const pName = attr(p, "name")?.trim();
                const pVal = attr(p, "value") ?? p.text.trim();
                if (pName && pVal !== undefined) vsMap[pName] = pVal;
              }
            }
            if (vsName) valueSets.set(vsName, vsMap);
            else if (Object.keys(vsMap).length > 0 && valueSets.size === 0) valueSets.set("__first__", vsMap);
          }
        }
      }
    }
    const chosenSet = (activeSetName ? valueSets.get(activeSetName) : undefined) ?? valueSets.values().next().value;
    Object.assign(globalSubstitutions, subDefaults, chosenSet ?? {});
  }

  const modeledProjectTags = new Set([
    "definitions",
    "schematic",
    "user",
    "component",
    "bus",
    "wire",
    "sticky",
    "line",
    "frame",
    "graph",
  ]);
  if (!isHeadless) {
    for (const ch of rootEl.children) {
      const ctag = ch.name.toLowerCase();
      if (ctag === "paramlist" && attr(ch, "name")?.toLowerCase() === "settings") continue;
      if (ctag === "param" && settingParamSet.has(ch)) continue;
      if (modeledProjectTags.has(ctag)) continue;
      rawProjectXml.push(xmlContent.slice(ch.start, ch.end));
    }
  }

  function findDefinitions(el: XmlElement): XmlElement[] {
    const out: XmlElement[] = [];
    if (el.name.toLowerCase() === "definition") {
      out.push(el);
    }
    for (const c of el.children) {
      out.push(...findDefinitions(c));
    }
    return out;
  }

  function findStationCanvases(el: XmlElement): XmlElement[] {
    const out: XmlElement[] = [];
    if (el.name.toLowerCase() === "schematic" && attr(el, "classid")?.toLowerCase() === "stationcanvas") {
      out.push(el);
    }
    for (const c of el.children) {
      out.push(...findStationCanvases(c));
    }
    return out;
  }

  for (const sc of findStationCanvases(rootEl)) {
    excludedElements.add(sc);
  }

  const allDefinitions = findDefinitions(rootEl);
  const hasMainDef = allDefinitions.some((d) => attr(d, "name") === "Main");
  const stationRootEl = !hasMainDef
    ? (allDefinitions.find((d) => attr(d, "classid") === "Station") ??
      allDefinitions.find((d) => attr(d, "name") === projectName))
    : undefined;
  for (const defEl of allDefinitions) {
    const defName = attr(defEl, "name");
    const defId = attr(defEl, "id");
    const classId = attr(defEl, "classid");
    const defType = attr(defEl, "type");

    if (classId === "StationDefn" || classId === "TLineDefn" || classId === "CableDefn" || defName === "DS") {
      excludedElements.add(defEl);
      if (!isHeadless) rawDefinitionsXml.push(xmlContent.slice(defEl.start, defEl.end));
      if (classId === "TLineDefn") {
        const parsedTl = parseTLineDefnElement(defEl);
        if (parsedTl) tlineDefinitions.set(parsedTl.name, parsedTl);
      } else if (classId === "CableDefn") {
        const parsedCab = parseCableDefnElement(defEl);
        if (parsedCab) cableDefinitions.set(parsedCab.name, parsedCab);
      }
      continue;
    }

    if (defName && classId === "UserCmpDefn") {
      const defPorts: PscxPort[] = [];
      const seenPortNames = new Set<string>();

      function findPorts(el: XmlElement) {
        if (el.name.toLowerCase() === "port") {
          const portX = parseFloat(attr(el, "x") || "0");
          const portY = parseFloat(attr(el, "y") || "0");

          let pName = attr(el, "name") || "p";
          let pDim = parseInt(attr(el, "dim") || "1", 10);
          let pElectype: string | undefined;
          let pMode: string | undefined;

          function readPortParams(pel: XmlElement) {
            if (pel.name.toLowerCase() === "param") {
              const pname = attr(pel, "name")?.toLowerCase();
              const pval = attr(pel, "value") ?? pel.text.trim();
              if (pname === "name" && pval) pName = pval;
              else if (pname === "dim" && pval) pDim = parseInt(pval, 10);
              else if (pname === "electype") pElectype = pval;
              else if (pname === "mode") pMode = pval;
            }
            for (const pc of pel.children) readPortParams(pc);
          }
          readPortParams(el);

          if (!seenPortNames.has(pName)) {
            seenPortNames.add(pName);
            const kindAttr = attr(el, "kind");
            const kind: PortKind =
              kindAttr === "signal" || kindAttr === "control" || kindAttr === "electrical"
                ? kindAttr
                : pMode !== undefined
                  ? pMode === "3"
                    ? "electrical"
                    : "signal"
                  : pElectype === "0" || pElectype === "signal"
                    ? "signal"
                    : "electrical";

            defPorts.push({
              id: pName,
              name: pName,
              kind,
              dimension: isNaN(pDim) ? 1 : pDim,
              position: { x: portX, y: portY },
            });
          }
        }
        for (const c of el.children) findPorts(c);
      }
      findPorts(defEl);

      if (defPorts.length > 0) {
        definitionPorts.set(defName, defPorts);
      }
    }

    if (defName && (classId === "UserCmpDefn" || defType === "module")) {
      let svgXml: string | undefined;
      let graphicsXml: string | undefined;
      let formXml: string | undefined;
      let desc: string | undefined;
      let scriptSegments: Map<string, PscadScriptSegment> | undefined;
      let flyBy: PscadFlyByDoc | undefined;
      let checks: PscadCheckRule[] | undefined;
      let parameterConditions: Record<string, string> | undefined;
      const defRawExtraXml: string[] = [];

      for (const c of defEl.children) {
        const cname = c.name.toLowerCase();
        if (cname === "svg") {
          if (!isHeadless) svgXml = xmlContent.slice(c.start, c.end);
        } else if (cname === "graphics") {
          if (!isHeadless) graphicsXml = xmlContent.slice(c.start, c.end);
        } else if (cname === "form") {
          if (!isHeadless) formXml = xmlContent.slice(c.start, c.end);
          // Collect parameter conditions even in fast parse if present
          const walkConds = (fel: XmlElement) => {
            if (fel.name.toLowerCase() === "parameter") {
              const pn = attr(fel, "name");
              const cond = attr(fel, "cond");
              if (pn && cond) {
                parameterConditions ??= {};
                parameterConditions[pn] = cond;
              }
            }
            for (const fc of fel.children) walkConds(fc);
          };
          walkConds(c);
        } else if (cname === "paramlist" && !isHeadless) {
          let handledDesc = false;
          for (const p of c.children) {
            if (attr(p, "name")?.toLowerCase() === "description") {
              desc = attr(p, "value") ?? p.text.trim();
              handledDesc = true;
            }
          }
          if (!handledDesc || attr(c, "name")?.toLowerCase() !== "description") {
            if (!handledDesc) defRawExtraXml.push(xmlContent.slice(c.start, c.end));
          }
        } else if (cname === "script") {
          scriptSegments = parseScriptElement(c, xmlContent, lineStarts);
          if (!isHeadless) {
            const flyByText = scriptSegments.get("flyby")?.content;
            if (flyByText) {
              flyBy = parseFlyBySegment(flyByText);
            }
            const checksText = scriptSegments.get("checks")?.content;
            if (checksText) {
              checks = parseChecksSegment(checksText);
            }
          }
        } else if (cname !== "schematic" && !isHeadless) {
          defRawExtraXml.push(xmlContent.slice(c.start, c.end));
        }
      }

      // If description was empty or unset, fall back to the first line of the FlyBy summary
      if ((!desc || !desc.trim()) && flyBy?.summary) {
        desc = flyBy.summary.split("\n")[0]?.trim();
      }

      projectDefinitions.set(defName, {
        ...(defId ? { id: defId } : {}),
        name: defName,
        ...(classId ? { classId } : {}),
        description: desc,
        svgXml,
        graphicsXml,
        formXml,
        ports: definitionPorts.get(defName),
        parameterConditions,
        scriptSegments,
        flyBy,
        checks,
        ...(defRawExtraXml.length > 0 ? { rawExtraXml: defRawExtraXml } : {}),
      });
    }

    const hasSchematic = defEl.children.some((c) => c.name.toLowerCase() === "schematic");
    if (
      defEl !== stationRootEl &&
      defName &&
      defName !== "Main" &&
      (classId === "UserCmpDefn" || classId === "Station" || defType === "module") &&
      hasSchematic
    ) {
      subModuleDefs.push({ name: defName, element: defEl });
      excludedElements.add(defEl);
    }
  }

  function parseModule(modId: string, modName: string, container: XmlElement, skipExcluded: boolean): PscxModule {
    const moduleDisabledLayers = new Set<string>(projectDisabledLayers);
    collectDisabledLayers(container, moduleDisabledLayers);
    for (const ch of container.children) {
      if (ch.name.toLowerCase() === "schematic") collectDisabledLayers(ch, moduleDisabledLayers);
    }
    const mod: PscxModule = {
      id: modId,
      name: modName,
      components: [],
      buses: [],
      wires: [],
    };

    let autoIdCounter = 1;
    let wireId = 1;
    let stickyId = 1;
    let lineId = 1;
    let graphId = 1;
    const stickies: PscxSticky[] = [];
    const lines: PscxLine[] = [];
    const graphFrames: PscadGraphFrame[] = [];
    const rawExtraXml: string[] = [];

    function parseBusElement(el: XmlElement, verticesFromWire: Point2D[], isWireBus: boolean): void {
      let innerName: string | undefined;
      let innerNameOffset: number | undefined;
      let innerNameLen: number | undefined;
      let paramBaseKv: string | undefined;
      let paramPhases: string | undefined;

      function findBusParams(bel: XmlElement) {
        if (bel.name.toLowerCase() === "param") {
          const pname = attr(bel, "name");
          const pvalAttr = attrObj(bel, "value");
          const pval = pvalAttr?.value ?? bel.text.trim();
          const lower = pname?.toLowerCase();
          if (lower === "name") {
            innerName = pval;
            innerNameOffset = pvalAttr ? (pvalAttr.valueStart ?? pvalAttr.start) : bel.start + 1;
            innerNameLen = pval.length;
          } else if (lower === "basekv" || lower === "vbase" || lower === "v_base") {
            paramBaseKv = pval;
          } else if (lower === "phases" || lower === "phasecount") {
            paramPhases = pval;
          }
        }
        for (const c of bel.children) findBusParams(c);
      }
      findBusParams(el);

      const posX = parseFloat(attr(el, "x") || "0");
      const posY = parseFloat(attr(el, "y") || "0");
      const vertices: Point2D[] = [...verticesFromWire];
      if (!isWireBus) {
        for (const ch of el.children) {
          if (ch.name.toLowerCase() === "vertex") {
            vertices.push({
              x: posX + parseFloat(attr(ch, "x") || "0"),
              y: posY + parseFloat(attr(ch, "y") || "0"),
            });
          }
        }
        if (vertices.length === 0) {
          const wAttr = attr(el, "w");
          const hAttr = attr(el, "h");
          if (wAttr !== undefined || hAttr !== undefined) {
            const dw = parseFloat(wAttr || "0");
            const dh = parseFloat(hAttr || "0");
            if ((dw !== 0 && !isNaN(dw)) || (dh !== 0 && !isNaN(dh))) {
              vertices.push({ x: posX, y: posY }, { x: posX + (isNaN(dw) ? 0 : dw), y: posY + (isNaN(dh) ? 0 : dh) });
            }
          }
        }
      }

      const attrNameAttr = attrObj(el, "name");
      const attrIdAttr = attrObj(el, "id");
      const busName = innerName || attrNameAttr?.value || `Bus_${autoIdCounter++}`;
      const busId = attrIdAttr?.value || busName;
      const busLocOffset =
        innerNameOffset ??
        (attrNameAttr ? (attrNameAttr.valueStart ?? attrNameAttr.start) : undefined) ??
        (attrIdAttr ? (attrIdAttr.valueStart ?? attrIdAttr.start) : undefined) ??
        el.start + 1;
      const busTokenLen = innerNameLen ?? attrNameAttr?.value.length ?? attrIdAttr?.value.length ?? el.name.length;
      const loc = offsetToLineCol(lineStarts, busLocOffset);

      const vbaseStr =
        attr(el, "vbase") || attr(el, "v_base") || attr(el, "basekv") || attr(el, "BaseKV") || paramBaseKv || "0";
      const vbase = parseFloat(vbaseStr);
      const phasesParsed = parseInt(attr(el, "phases") || paramPhases || "3", 10);
      const phaseCount = isNaN(phasesParsed) || phasesParsed <= 0 ? 3 : phasesParsed;
      const startPt = vertices[0] ?? { x: posX, y: posY };
      const lengthAttr = parseFloat(attr(el, "length") || attr(el, "w") || attr(el, "h") || "");
      const segLen =
        vertices.length >= 2
          ? distance(startPt, vertices[vertices.length - 1]!) || (Number.isFinite(lengthAttr) ? lengthAttr : 50)
          : Number.isFinite(lengthAttr) && lengthAttr > 0
            ? lengthAttr
            : 50;

      const busEntry: PscxBus = {
        id: busId,
        name: busName,
        voltageBaseKv: vbase > 0 ? vbase : undefined,
        position: startPt,
        length: segLen,
        ...(vertices.length >= 2 ? { vertices } : {}),
        phaseCount,
        line: loc.line,
        column: loc.column,
        endColumn: loc.column + Math.max(1, busTokenLen),
        sourceRange: { startOffset: el.start, endOffset: el.end },
      };
      mod.buses.push(busEntry);
    }

    function readElementParams(pel: XmlElement): Record<string, string> {
      const out: Record<string, string> = {};
      for (const ch of pel.children) {
        const ct = ch.name.toLowerCase();
        if (ct === "param") {
          const pn = attr(ch, "name");
          const pv = attr(ch, "value") ?? ch.text.trim();
          if (pn && pv !== undefined) out[pn.toLowerCase()] = pv;
        } else if (ct === "paramlist") {
          Object.assign(out, readElementParams(ch));
        }
      }
      return out;
    }

    function extractGraphElement(
      gel: XmlElement,
      fallbackTitle: string,
      frameGeom?: { x: number; y: number; width: number; height: number; xLabel?: string | undefined },
    ): void {
      const gClass = (attr(gel, "classid") || "").toLowerCase();
      const gParams = readElementParams(gel);
      const kind: PscadGraphFrame["kind"] = gClass.includes("xy")
        ? "xy"
        : gClass.includes("poly")
          ? "poly"
          : gClass.includes("overlay")
            ? "overlay"
            : "graphframe";
      const title = (
        gParams["title"] ??
        gParams["name"] ??
        attr(gel, "title") ??
        attr(gel, "name") ??
        fallbackTitle
      ).trim();
      const ymin = Number(gParams["ymin"] ?? gParams["min"]);
      const ymax = Number(gParams["ymax"] ?? gParams["max"]);
      const curves: string[] = [];
      const curveNames: string[] = [];
      const seenCurves = new Set<string>();
      const pushCurve = (c: string | undefined, displayName?: string | undefined) => {
        const trimmed = c?.trim();
        if (trimmed && !seenCurves.has(trimmed)) {
          seenCurves.add(trimmed);
          curves.push(trimmed);
          const dn = displayName?.trim();
          if (dn) curveNames.push(dn);
        }
      };

      const walkGraphChildren = (node: XmlElement) => {
        for (const ch of node.children) {
          const ct = ch.name.toLowerCase();
          if (
            ct === "curve" ||
            ct === "trace" ||
            (ct === "user" && (attr(ch, "classid") || "").toLowerCase().includes("curve"))
          ) {
            const cp = readElementParams(ch);
            const displayName = cp["name"] ?? attr(ch, "name") ?? attr(ch, "id");
            pushCurve(
              attr(ch, "link") ??
                cp["link"] ??
                attr(ch, "pgb") ??
                cp["pgb"] ??
                cp["name"] ??
                attr(ch, "name") ??
                attr(ch, "id"),
              displayName,
            );
          } else if (ct !== "graph" && ct !== "paramlist" && ct !== "param") {
            walkGraphChildren(ch);
          }
        }
      };
      walkGraphChildren(gel);

      if (curves.length === 0 && gParams["curves"]) {
        for (const c of gParams["curves"].split(/[,\s;]+/)) pushCurve(c, c);
      }
      const gx = parseFloat(attr(gel, "x") || "");
      const gy = parseFloat(attr(gel, "y") || "");
      const gw = parseFloat(attr(gel, "w") || "");
      const gh = parseFloat(attr(gel, "h") || "");
      const posX = Number.isFinite(gx) ? gx : frameGeom?.x;
      const posY = Number.isFinite(gy) ? gy : frameGeom?.y;
      const width = Number.isFinite(gw) && gw > 0 ? gw : frameGeom?.width;
      const height = Number.isFinite(gh) && gh > 0 ? gh : frameGeom?.height;
      const xLabel = gParams["xtitle"] ?? gParams["xlabel"] ?? frameGeom?.xLabel;
      const gid = attr(gel, "id") || `graph_${graphId++}`;
      graphFrames.push({
        id: gid,
        title: title || gid,
        kind,
        curves,
        curveNames: curveNames.length > 0 ? curveNames : undefined,
        min: Number.isFinite(ymin) ? ymin : undefined,
        max: Number.isFinite(ymax) ? ymax : undefined,
        xLabel: xLabel?.trim() || undefined,
        position: posX !== undefined && posY !== undefined ? { x: posX, y: posY } : undefined,
        width,
        height,
      });
    }

    function walk(el: XmlElement) {
      if (skipExcluded && excludedElements.has(el)) return;

      const tag = el.name.toLowerCase();
      if (tag === "svg" || tag === "graphics" || tag === "form" || tag === "script") return;

      if (tag === "frame") {
        const fClass = (attr(el, "classid") || "").toLowerCase();
        if (fClass === "graphframe" || !fClass) {
          const fParams = readElementParams(el);
          const fTitle = (fParams["title"] ?? fParams["name"] ?? attr(el, "name") ?? attr(el, "id") ?? "Graph").trim();
          const fx = parseFloat(attr(el, "x") || "");
          const fy = parseFloat(attr(el, "y") || "");
          const fw = parseFloat(attr(el, "w") || "");
          const fh = parseFloat(attr(el, "h") || "");
          const frameGeom =
            Number.isFinite(fx) && Number.isFinite(fy) && Number.isFinite(fw) && fw > 0 && Number.isFinite(fh) && fh > 0
              ? { x: fx, y: fy, width: fw, height: fh, xLabel: fParams["xtitle"] ?? fParams["xlabel"] }
              : undefined;
          const nestedGraphs: XmlElement[] = [];
          const findGraphs = (node: XmlElement) => {
            for (const ch of node.children) {
              if (ch.name.toLowerCase() === "graph") nestedGraphs.push(ch);
              else findGraphs(ch);
            }
          };
          findGraphs(el);
          if (nestedGraphs.length > 0) {
            const subH = frameGeom ? frameGeom.height / nestedGraphs.length : 0;
            for (let gi = 0; gi < nestedGraphs.length; gi++) {
              const g = nestedGraphs[gi]!;
              const sliceGeom = frameGeom
                ? { ...frameGeom, y: Math.round(frameGeom.y + gi * subH), height: Math.round(subH) }
                : undefined;
              extractGraphElement(g, fTitle, sliceGeom);
            }
          } else {
            extractGraphElement(el, fTitle, frameGeom);
          }
          return;
        }
      }

      if (tag === "graph") {
        extractGraphElement(el, attr(el, "name") || attr(el, "id") || "Graph");
        return;
      }

      if (tag === "user" || tag === "component") {
        const defn = attr(el, "defn") || attr(el, "name") || attr(el, "type") || "Component";
        const idAttr = attrObj(el, "id");
        const id = idAttr?.value || String(autoIdCounter++);
        const cmpLocOffset = idAttr ? (idAttr.valueStart ?? idAttr.start) : el.start + 1;
        const cmpTokenLen = idAttr ? idAttr.value.length : el.name.length;
        const loc = offsetToLineCol(lineStarts, cmpLocOffset);
        const posX = parseFloat(attr(el, "x") || "0");
        const posY = parseFloat(attr(el, "y") || "0");
        const width = parseFloat(attr(el, "w") || "0");
        const height = parseFloat(attr(el, "h") || "0");
        const orientRaw = parseInt(attr(el, "orient") || "0", 10);
        const zRaw = parseInt(attr(el, "z") || "0", 10);
        const z = isNaN(zRaw) ? 0 : zRaw;
        const mirrorAttr = attr(el, "mirror");
        const mirror = mirrorAttr === "true" || mirrorAttr === "1" || (orientRaw >= 4 && orientRaw <= 7);
        const disableAttr = attr(el, "disable");
        const layerName = attr(el, "layer")?.trim() || undefined;
        const disabledByLayer = layerName !== undefined && moduleDisabledLayers.has(layerName.toLowerCase());
        const disabled = disableAttr === "true" || disableAttr === "1" || disabledByLayer;

        const rotation =
          orientRaw >= 0 && orientRaw <= 3
            ? orientRaw * 90
            : orientRaw >= 4 && orientRaw <= 7
              ? (orientRaw - 4) * 90
              : isNaN(orientRaw)
                ? 0
                : orientRaw % 360;

        const params: Record<string, string | number> = {};
        const paramLocations: Record<string, { line: number; column: number }> = {};
        const ports: PscxPort[] = [];

        function collectCmpChildren(c: XmlElement) {
          const cTag = c.name.toLowerCase();
          if (cTag === "param" || cTag === "parameter") {
            const pNameAttr = attrObj(c, "name");
            const pName = pNameAttr?.value;
            const pVal = attr(c, "value") ?? c.text.trim();
            if (pName && pVal !== undefined) {
              params[pName] = parseParamValue(pVal);
              const nameOffsetInParam = pNameAttr ? (pNameAttr.valueStart ?? pNameAttr.start) : c.start + 1;
              paramLocations[pName] = offsetToLineCol(lineStarts, nameOffsetInParam);
            }
          } else if (cTag === "port") {
            const portName = attr(c, "name") || "p";
            const posVal = attr(c, "pos");
            const kindVal = (attr(c, "kind") as PortKind) || "electrical";
            const dimVal = parseInt(attr(c, "dim") || "3", 10);
            ports.push({
              id: `${id}_${portName}`,
              name: portName,
              kind: kindVal,
              dimension: isNaN(dimVal) ? 3 : dimVal,
              position: parsePoint(posVal),
            });
          } else {
            for (const child of c.children) collectCmpChildren(child);
          }
        }
        for (const child of el.children) collectCmpChildren(child);

        const cleanDefn = defn.includes(":") ? defn.split(":").pop()! : defn;
        if (ports.length === 0) {
          if (definitionPorts.has(cleanDefn)) {
            const seenInheritedNames = new Set<string>();
            for (const dp of definitionPorts.get(cleanDefn)!) {
              if (seenInheritedNames.has(dp.name)) continue;
              seenInheritedNames.add(dp.name);
              ports.push({
                id: `${id}_${dp.name}`,
                name: dp.name,
                kind: dp.kind,
                dimension: dp.dimension,
                position: { ...dp.position },
              });
            }
          } else {
            const masterPorts =
              MASTER_LIBRARY_PORTS[cleanDefn.toLowerCase()] ?? EXTRA_MASTER_PORT_LAYOUTS[cleanDefn.toLowerCase()];
            if (masterPorts) {
              for (const mp of masterPorts) {
                ports.push({
                  id: `${id}_${mp.name}`,
                  name: mp.name,
                  kind: mp.kind,
                  dimension: mp.dim,
                  position: { x: mp.x, y: mp.y },
                });
              }
            }
          }
        }

        const nameAttr = attr(el, "name");
        const paramName = (params["Name"] ?? params["name"]) as string | number | undefined;
        const instanceName =
          paramName !== undefined && String(paramName).trim() !== ""
            ? String(paramName).trim()
            : nameAttr && nameAttr.trim() !== ""
              ? nameAttr.trim()
              : `${defn}_${id}`;

        mod.components.push({
          id,
          definitionName: defn,
          instanceName,
          position: { x: posX, y: posY },
          width: width > 0 ? width : undefined,
          height: height > 0 ? height : undefined,
          rotation,
          mirror: mirror || undefined,
          disabled: disabled || undefined,
          ...(layerName ? { layer: layerName } : {}),
          z,
          parameters: params,
          paramLocations,
          ports,
          line: loc.line,
          column: loc.column,
          endColumn: loc.column + Math.max(1, cmpTokenLen),
          sourceRange: { startOffset: el.start, endOffset: el.end },
        });
        return;
      }

      if (tag === "bus") {
        parseBusElement(el, [], false);
        return;
      }

      if (tag === "wire") {
        const classId = attr(el, "classid") || "";
        if (classId.toLowerCase() === "branch") {
          for (const c of el.children) walk(c);
          return;
        }

        const wireX = parseFloat(attr(el, "x") || "0");
        const wireY = parseFloat(attr(el, "y") || "0");
        const vertices: Point2D[] = [];

        function collectVertices(wel: XmlElement) {
          if (wel.name.toLowerCase() === "vertex" || wel.name.toLowerCase() === "point") {
            const vx = parseFloat(attr(wel, "x") || "0") + wireX;
            const vy = parseFloat(attr(wel, "y") || "0") + wireY;
            vertices.push({ x: vx, y: vy });
          }
          for (const c of wel.children) collectVertices(c);
        }
        collectVertices(el);

        if (vertices.length === 0) {
          const x1Attr = attr(el, "x1") ?? attr(el, "x");
          const y1Attr = attr(el, "y1") ?? attr(el, "y");
          const x2Attr = attr(el, "x2");
          const y2Attr = attr(el, "y2");
          const wAttr = attr(el, "w");
          const hAttr = attr(el, "h");
          if (x2Attr !== undefined || y2Attr !== undefined) {
            const x1 = parseFloat(x1Attr || "0");
            const y1 = parseFloat(y1Attr || "0");
            const x2 = parseFloat(x2Attr ?? x1Attr ?? "0");
            const y2 = parseFloat(y2Attr ?? y1Attr ?? "0");
            vertices.push({ x: isNaN(x1) ? 0 : x1, y: isNaN(y1) ? 0 : y1 });
            vertices.push({ x: isNaN(x2) ? 0 : x2, y: isNaN(y2) ? 0 : y2 });
          } else if (wAttr !== undefined || hAttr !== undefined) {
            const dw = parseFloat(wAttr || "0");
            const dh = parseFloat(hAttr || "0");
            if ((dw !== 0 && !isNaN(dw)) || (dh !== 0 && !isNaN(dh))) {
              vertices.push({ x: wireX, y: wireY });
              vertices.push({ x: wireX + (isNaN(dw) ? 0 : dw), y: wireY + (isNaN(dh) ? 0 : dh) });
            }
          }
        }

        if (classId.toLowerCase() === "bus") {
          parseBusElement(el, vertices, true);
          return;
        }

        if (vertices.length >= 2) {
          const attrWireId = attr(el, "id");
          const wLoc = offsetToLineCol(lineStarts, el.start);
          mod.wires.push({
            id: attrWireId || `wire_${wireId++}`,
            vertices,
            connectedPortIds: [],
            line: wLoc.line,
            sourceRange: { startOffset: el.start, endOffset: el.end },
          });
        }
        return;
      }

      if (tag === "sticky") {
        const sx = parseFloat(attr(el, "x") || "0");
        const sy = parseFloat(attr(el, "y") || "0");
        const sw = parseFloat(attr(el, "w") || "200");
        const sh = parseFloat(attr(el, "h") || "100");
        const sid = attr(el, "id") || `sticky_${stickyId++}`;

        let text = "";
        if (el.cdata.length > 0) {
          text = el.cdata[0]!.text.trim();
        } else {
          let prev: string;
          let stripped = el.text;
          do {
            prev = stripped;
            stripped = stripped.replace(/<[^><]+>/g, "");
          } while (stripped !== prev);
          text = stripped.trim();
        }

        if (text) {
          stickies.push({
            id: sid,
            position: { x: sx, y: sy },
            width: sw,
            height: sh,
            text,
          });
        }
        return;
      }

      if (tag === "line") {
        const classId = attr(el, "classid") || "";
        if (classId.toLowerCase() !== "divider") {
          if (!isHeadless) rawExtraXml.push(xmlContent.slice(el.start, el.end));
          return;
        }
        const lx = parseFloat(attr(el, "x") || "0");
        const ly = parseFloat(attr(el, "y") || "0");
        const lw = parseFloat(attr(el, "w") || "0");
        const lh = parseFloat(attr(el, "h") || "0");
        const lid = attr(el, "id") || `line_${lineId++}`;
        const lcolor = attr(el, "color");
        lines.push({
          id: lid,
          classId,
          x1: lx,
          y1: ly,
          x2: lx + lw,
          y2: ly + lh,
          ...(lcolor ? { color: lcolor } : {}),
          sourceRange: { startOffset: el.start, endOffset: el.end },
        });
        return;
      }

      if (
        !isHeadless &&
        el !== container &&
        tag !== "schematic" &&
        tag !== "definition" &&
        tag !== "definitions" &&
        tag !== "project" &&
        tag !== "paramlist" &&
        tag !== "param" &&
        tag !== "layers" &&
        tag !== "hierarchy"
      ) {
        // Check if this element contains modeled schematic children; if not, preserve as rawExtraXml
        const hasSchematicChild = el.children.some((c) => {
          const ct = c.name.toLowerCase();
          return (
            ct === "user" ||
            ct === "component" ||
            ct === "bus" ||
            ct === "wire" ||
            ct === "sticky" ||
            ct === "line" ||
            ct === "frame" ||
            ct === "graph" ||
            ct === "schematic" ||
            ct === "definition"
          );
        });
        if (!hasSchematicChild) {
          rawExtraXml.push(xmlContent.slice(el.start, el.end));
          return;
        }
      }

      for (const c of el.children) walk(c);
    }

    walk(container);

    if (stickies.length > 0) {
      mod.stickies = stickies;
    }
    if (lines.length > 0) {
      mod.lines = lines;
    }
    if (graphFrames.length > 0) {
      mod.graphFrames = graphFrames;
    }
    if (rawExtraXml.length > 0) {
      mod.rawExtraXml = rawExtraXml;
    }
    const modDefGraphic = projectDefinitions.get(modName);
    if (modDefGraphic?.description) {
      mod.description = modDefGraphic.description;
    }

    const modelDef = modelDefs?.get(modName);
    refineModulePorts(mod, modelDef);
    if (modelDef) {
      const form = readDefinitionForm(modelDef);
      if (form) {
        const defaults: Record<string, string> = {};
        for (const cat of form.categories) for (const p of cat.parameters) defaults[p.name] = p.defaultValue;
        mod.parameterDefaults = defaults;
      }
    }
    snapWireConnections(mod);
    return mod;
  }

  const rootDefEl = allDefinitions.find((d) => attr(d, "name") === "Main") ?? stationRootEl;
  const rootModId = (rootDefEl && attr(rootDefEl, "id")) || "Main";
  const rootModule = parseModule(rootModId, "Main", rootEl, true);
  const envSigParts: string[] = [projectName];
  for (const dp of definitionPorts.get("Main") ?? []) {
    envSigParts.push(`M:${dp.name}@${dp.position.x},${dp.position.y},${dp.kind},${dp.dimension}`);
  }
  if (modelDefs) {
    for (const [dName, dModel] of modelDefs) {
      if (dModel.ports.length > 0) {
        envSigParts.push(
          `D:${dName}=${dModel.ports.map((p) => `${p.name}@${p.x},${p.y},${p.mode},${p.datatype},${p.electype},${p.dim}`).join(";")}`,
        );
      }
    }
  }
  const envHash = fnv1a32(envSigParts.join("|")).toString(16);

  const subModules = new Map<string, PscxModule>();
  for (const sub of subModuleDefs) {
    const subId = attr(sub.element, "id") || sub.name;
    const canCache =
      !isHeadless &&
      !options?.external &&
      sub.element.start >= 0 &&
      sub.element.end > sub.element.start &&
      sub.element.end <= xmlContent.length;
    if (canCache) {
      const slice = xmlContent.slice(sub.element.start, sub.element.end);
      const baseLine = offsetToLineCol(lineStarts, sub.element.start).line;
      const cacheKey = `${sub.name}:${envHash}:${fnv1a32(slice).toString(16)}`;
      const hit = subModuleIncrementalCache.get(cacheKey);
      if (hit && hit.sliceText === slice) {
        subModuleCacheHits++;
        subModules.set(sub.name, cloneAndShiftModule(hit, sub.element.start, baseLine));
        continue;
      }
      subModuleCacheMisses++;
      const parsedMod = parseModule(subId, sub.name, sub.element, false);
      if (subModuleIncrementalCache.size >= MAX_SUBMODULE_CACHE_ENTRIES) {
        const oldestKey = subModuleIncrementalCache.keys().next().value;
        if (oldestKey !== undefined) subModuleIncrementalCache.delete(oldestKey);
      }
      const entry: CachedSubModuleEntry = {
        sliceText: slice,
        baseStartOffset: sub.element.start,
        baseLine,
        mod: parsedMod,
      };
      subModuleIncrementalCache.set(cacheKey, entry);
      subModules.set(sub.name, cloneAndShiftModule(entry, sub.element.start, baseLine));
    } else {
      subModules.set(sub.name, parseModule(subId, sub.name, sub.element, false));
    }
  }

  return {
    name: projectName,
    version,
    projectType,
    settings,
    rootModule,
    subModules,
    linkedLibraries,
    definitions: projectDefinitions,
    ...(tlineDefinitions.size > 0 ? { tlineDefinitions } : {}),
    ...(cableDefinitions.size > 0 ? { cableDefinitions } : {}),
    ...(Object.keys(globalSubstitutions).length > 0 ? { globalSubstitutions } : {}),
    ...(rawProjectXml.length > 0 ? { rawProjectXml } : {}),
    ...(rawDefinitionsXml.length > 0 ? { rawDefinitionsXml } : {}),
    ...(doc.errors.length > 0 ? { xmlErrors: doc.errors } : {}),
  };
}

/**
 * Parses a PSCAD `.pscx` / `.pslx` / `.pswx` XML string into a structured `PscxProject`
 * using the lossless XML CST parser from `@modelscript/dsl/xml`.
 */
export function parsePscx(
  xmlContent: string,
  options?: { external?: ExternalDefinitions; headless?: boolean; cstTree?: { rootNode?: unknown } | null },
): PscxProject {
  return parsePscxCst(xmlContent, options);
}

/**
 * Snaps wire endpoints to nearby component ports, buses, and chained wires within SNAP_TOLERANCE.
 */
const SNAP_TOLERANCE = 15.0; // 15 pixels/units snap radius

/**
 * Euclidean distance between two 2D schematic canvas points.
 */
function distance(p1: Point2D, p2: Point2D): number {
  const dx = p1.x - p2.x;
  const dy = p1.y - p2.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Shortest Euclidean distance from point p to line segment [a, b].
 */
function pointToSegmentDistance(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return distance(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

/**
 * Computes world coordinates of a component port accounting for rotation and mirroring.
 */
export function computePortWorldPosition(
  cmpPos: Point2D,
  portOffset: Point2D,
  rotationDeg = 0,
  mirror = false,
): Point2D {
  // Apply horizontal reflection before 2D rotation matrix R(theta)
  const lx = mirror ? -portOffset.x : portOffset.x;
  const ly = portOffset.y;
  const rad = ((rotationDeg % 360) * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad) * 1e6) / 1e6;
  const sin = Math.round(Math.sin(rad) * 1e6) / 1e6;
  return {
    x: cmpPos.x + (lx * cos - ly * sin),
    y: cmpPos.y + (lx * sin + ly * cos),
  };
}

/**
 * Spatial hash grid with 36px cell size for O(W) schematic wire/port/bus proximity queries.
 */
const SPATIAL_GRID_CELL = 36;

function gridCellKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

function addPointToGrid<T>(grid: Map<string, T[]>, pt: Point2D, item: T): void {
  const key = gridCellKey(Math.floor(pt.x / SPATIAL_GRID_CELL), Math.floor(pt.y / SPATIAL_GRID_CELL));
  let bucket = grid.get(key);
  if (!bucket) {
    bucket = [];
    grid.set(key, bucket);
  }
  bucket.push(item);
}

function addSegmentToGrid<T>(grid: Map<string, T[]>, a: Point2D, b: Point2D, item: T): void {
  const minCx = Math.floor(Math.min(a.x, b.x) / SPATIAL_GRID_CELL);
  const maxCx = Math.floor(Math.max(a.x, b.x) / SPATIAL_GRID_CELL);
  const minCy = Math.floor(Math.min(a.y, b.y) / SPATIAL_GRID_CELL);
  const maxCy = Math.floor(Math.max(a.y, b.y) / SPATIAL_GRID_CELL);
  const spanX = maxCx - minCx;
  const spanY = maxCy - minCy;
  if ((spanX + 1) * (spanY + 1) <= 64) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = gridCellKey(cx, cy);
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
    const key = gridCellKey(cx, cy);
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

function queryGridNeighborhood<T>(grid: Map<string, T[]>, pt: Point2D, out: Set<T>): void {
  const cx = Math.floor(pt.x / SPATIAL_GRID_CELL);
  const cy = Math.floor(pt.y / SPATIAL_GRID_CELL);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = grid.get(gridCellKey(cx + dx, cy + dy));
      if (bucket) {
        for (const item of bucket) out.add(item);
      }
    }
  }
}

function querySegmentNeighborhood<T>(grid: Map<string, T[]>, a: Point2D, b: Point2D, out: Set<T>): void {
  const minCx = Math.floor(Math.min(a.x, b.x) / SPATIAL_GRID_CELL) - 1;
  const maxCx = Math.floor(Math.max(a.x, b.x) / SPATIAL_GRID_CELL) + 1;
  const minCy = Math.floor(Math.min(a.y, b.y) / SPATIAL_GRID_CELL) - 1;
  const maxCy = Math.floor(Math.max(a.y, b.y) / SPATIAL_GRID_CELL) + 1;
  if ((maxCx - minCx + 1) * (maxCy - minCy + 1) <= 100) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = grid.get(gridCellKey(cx, cy));
        if (bucket) {
          for (const item of bucket) out.add(item);
        }
      }
    }
    return;
  }
  const steps = Math.max(maxCx - minCx, maxCy - minCy, 1) * 2;
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const pt = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    queryGridNeighborhood(grid, pt, out);
  }
}

/**
 * Resolves schematic electrical and control connectivity by snapping `<Wire>` vertices
 * to component ports and `<Bus>` segments within `SNAP_TOLERANCE`, grouping wireless
 * Data Labels / XNodes by name, and merging transitive multi-segment wire chains via Union-Find.
 */
function snapWireConnections(mod: PscxModule): void {
  type PortRef = { id: string; world: Point2D };
  const portGrid = new Map<string, PortRef[]>();
  const portById = new Map<string, PortRef>();
  for (const cmp of mod.components) {
    for (const port of cmp.ports) {
      const ref: PortRef = {
        id: port.id,
        world: computePortWorldPosition(cmp.position, port.position, cmp.rotation ?? 0, Boolean(cmp.mirror)),
      };
      portById.set(port.id, ref);
      addPointToGrid(portGrid, ref.world, ref);
    }
  }

  type BusSegRef = { busId: string; a: Point2D; b: Point2D };
  const busGrid = new Map<string, BusSegRef[]>();
  for (const bus of mod.buses) {
    if (bus.vertices && bus.vertices.length >= 2) {
      for (let k = 0; k < bus.vertices.length - 1; k++) {
        const a = bus.vertices[k]!;
        const b = bus.vertices[k + 1]!;
        addSegmentToGrid(busGrid, a, b, { busId: bus.id, a, b });
      }
    } else {
      const a = bus.position;
      const b: Point2D = { x: bus.position.x + (bus.length ?? 50), y: bus.position.y };
      addSegmentToGrid(busGrid, a, b, { busId: bus.id, a, b });
    }
  }

  const rawJunctions: Point2D[] = [];
  const junctionGrid = new Map<string, Point2D[]>();
  const addJunction = (pt: Point2D) => {
    const cand = new Set<Point2D>();
    queryGridNeighborhood(junctionGrid, pt, cand);
    for (const j of cand) {
      if (distance(j, pt) <= 6.0) return;
    }
    const rounded = { x: Math.round(pt.x), y: Math.round(pt.y) };
    rawJunctions.push(rounded);
    addPointToGrid(junctionGrid, rounded, rounded);
  };

  for (const wire of mod.wires) {
    if (wire.vertices.length < 2) continue;
    const start = wire.vertices[0]!;
    const end = wire.vertices[wire.vertices.length - 1]!;
    const connectedSet = new Set<string>(wire.connectedPortIds);
    let bestStartDist = SNAP_TOLERANCE + 1;
    let bestEndDist = SNAP_TOLERANCE + 1;

    const candPorts = new Set<PortRef>();
    for (let k = 0; k < wire.vertices.length - 1; k++) {
      querySegmentNeighborhood(portGrid, wire.vertices[k]!, wire.vertices[k + 1]!, candPorts);
    }

    for (const p of candPorts) {
      const dStart = distance(start, p.world);
      const dEnd = distance(end, p.world);
      if (dStart <= SNAP_TOLERANCE) {
        connectedSet.add(p.id);
        if (dStart < bestStartDist) {
          bestStartDist = dStart;
          wire.startPortId = p.id;
        }
      }
      if (dEnd <= SNAP_TOLERANCE) {
        connectedSet.add(p.id);
        if (dEnd < bestEndDist) {
          bestEndDist = dEnd;
          wire.endPortId = p.id;
        }
      }
      if (dStart > SNAP_TOLERANCE && dEnd > SNAP_TOLERANCE) {
        const segTol = p.id.endsWith("_tap") ? 19 : SNAP_TOLERANCE;
        for (let k = 0; k < wire.vertices.length - 1; k++) {
          if (pointToSegmentDistance(p.world, wire.vertices[k]!, wire.vertices[k + 1]!) <= segTol) {
            connectedSet.add(p.id);
            if (dStart <= 19 && !wire.startPortId && (dStart <= dEnd || Boolean(wire.endPortId))) {
              wire.startPortId = p.id;
            } else if (dEnd <= 19 && !wire.endPortId) {
              wire.endPortId = p.id;
            }
            break;
          }
        }
      }
    }

    const candBuses = new Set<BusSegRef>();
    queryGridNeighborhood(busGrid, start, candBuses);
    queryGridNeighborhood(busGrid, end, candBuses);
    for (const bseg of candBuses) {
      const dStart = pointToSegmentDistance(start, bseg.a, bseg.b);
      const dEnd = pointToSegmentDistance(end, bseg.a, bseg.b);
      if (dStart <= SNAP_TOLERANCE || dEnd <= SNAP_TOLERANCE) {
        connectedSet.add(bseg.busId);
        if (dStart <= SNAP_TOLERANCE && !wire.startPortId) wire.startPortId = bseg.busId;
        if (dEnd <= SNAP_TOLERANCE && !wire.endPortId) wire.endPortId = bseg.busId;
      }
    }

    wire.connectedPortIds = Array.from(connectedSet);
  }

  // Build wire segment grid once for ground voltmeters and wire-to-wire connectivity
  type WireSegRef = { wireIdx: number; a: Point2D; b: Point2D };
  const wireSegGrid = new Map<string, WireSegRef[]>();
  for (let wi = 0; wi < mod.wires.length; wi++) {
    const w = mod.wires[wi]!;
    for (let k = 0; k < w.vertices.length - 1; k++) {
      const a = w.vertices[k]!;
      const b = w.vertices[k + 1]!;
      addSegmentToGrid(wireSegGrid, a, b, { wireIdx: wi, a, b });
    }
  }

  const wiredPortSet = new Set<string>();
  for (const w of mod.wires) {
    for (const pid of w.connectedPortIds) wiredPortSet.add(pid);
  }

  // A ground voltmeter dropped on top of a wire (terminal unconnected, origin on the wire) taps that wire.
  for (const cmp of mod.components) {
    if (!cmp.definitionName.toLowerCase().endsWith(":voltmetergnd")) continue;
    const port = cmp.ports.find((p) => p.kind === "electrical");
    if (!port || wiredPortSet.has(port.id)) continue;
    const candSegs = new Set<WireSegRef>();
    queryGridNeighborhood(wireSegGrid, cmp.position, candSegs);
    for (const seg of candSegs) {
      if (pointToSegmentDistance(cmp.position, seg.a, seg.b) <= 2) {
        const w = mod.wires[seg.wireIdx]!;
        w.connectedPortIds = [...w.connectedPortIds, port.id];
        wiredPortSet.add(port.id);
        break;
      }
    }
  }

  // Group wireless Data Label / XNode / Pin components by shared label name
  const wirelessNetMap = new Map<string, Set<string>>();
  for (const cmp of mod.components) {
    const cleanDef = (
      cmp.definitionName.includes(":") ? cmp.definitionName.split(":").pop()! : cmp.definitionName
    ).toLowerCase();
    const isWirelessNode =
      cleanDef === "datalabel" ||
      cleanDef === "data_label" ||
      cleanDef === "xnode" ||
      cleanDef === "pin" ||
      cleanDef === "radio_link";
    if (isWirelessNode) {
      const labelName = String(
        cmp.parameters["Name"] ?? cmp.parameters["name"] ?? cmp.parameters["Label"] ?? cmp.instanceName ?? "",
      ).trim();
      if (labelName) {
        let portSet = wirelessNetMap.get(labelName);
        if (!portSet) {
          portSet = new Set<string>();
          wirelessNetMap.set(labelName, portSet);
        }
        for (const p of cmp.ports) {
          portSet.add(p.id);
        }
        const nearPorts = new Set<PortRef>();
        queryGridNeighborhood(portGrid, cmp.position, nearPorts);
        for (const ap of nearPorts) {
          if (distance(cmp.position, ap.world) <= SNAP_TOLERANCE) {
            portSet.add(ap.id);
          }
        }
      }
    }
  }

  if (wirelessNetMap.size > 0) {
    const wirelessRecord: Record<string, string[]> = {};
    for (const [label, pSet] of wirelessNetMap.entries()) {
      wirelessRecord[label] = Array.from(pSet);
    }
    mod.wirelessNets = wirelessRecord;
  }

  // Propagate connectivity across multi-segment wire chains / T-junctions & wireless nets
  const nWires = mod.wires.length;
  if (nWires >= 1) {
    const parent = Array.from({ length: nWires }, (_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]!]!;
        i = parent[i]!;
      }
      return i;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };

    type EndpointCluster = { pt: Point2D; count: number };
    const endpointGrid = new Map<string, EndpointCluster[]>();
    const endpointClusters: EndpointCluster[] = [];
    for (let i = 0; i < nWires; i++) {
      const w = mod.wires[i]!;
      if (w.vertices.length < 2) continue;
      for (const ep of [w.vertices[0]!, w.vertices[w.vertices.length - 1]!]) {
        const cand = new Set<EndpointCluster>();
        queryGridNeighborhood(endpointGrid, ep, cand);
        let matched: EndpointCluster | undefined;
        for (const c of cand) {
          if (distance(c.pt, ep) <= SNAP_TOLERANCE) {
            matched = c;
            break;
          }
        }
        if (matched) {
          matched.count++;
        } else {
          const cluster = { pt: ep, count: 1 };
          endpointClusters.push(cluster);
          addPointToGrid(endpointGrid, ep, cluster);
        }
      }
    }
    for (const ec of endpointClusters) {
      if (ec.count >= 3) addJunction(ec.pt);
    }

    const getOrCreateJunctionId = (pt: Point2D) => {
      addJunction(pt);
      return `junc_${Math.round(pt.x)}_${Math.round(pt.y)}`;
    };

    type WireEndRef = { wireIdx: number; isStart: boolean; pt: Point2D };
    const wireEndGrid = new Map<string, WireEndRef[]>();
    for (let i = 0; i < nWires; i++) {
      const w = mod.wires[i]!;
      if (w.vertices.length < 2) continue;
      const startPt = w.vertices[0]!;
      const endPt = w.vertices[w.vertices.length - 1]!;
      addPointToGrid(wireEndGrid, startPt, { wireIdx: i, isStart: true, pt: startPt });
      addPointToGrid(wireEndGrid, endPt, { wireIdx: i, isStart: false, pt: endPt });
    }

    for (let i = 0; i < nWires; i++) {
      const wA = mod.wires[i]!;
      if (wA.vertices.length < 2) continue;
      const aStart = wA.vertices[0]!;
      const aEnd = wA.vertices[wA.vertices.length - 1]!;

      for (const [isAStart, aPt] of [[true, aStart] as const, [false, aEnd] as const]) {
        const segCand = new Set<WireSegRef>();
        queryGridNeighborhood(wireSegGrid, aPt, segCand);
        for (const seg of segCand) {
          if (seg.wireIdx === i) continue;
          if (pointToSegmentDistance(aPt, seg.a, seg.b) <= SNAP_TOLERANCE) {
            const jId = getOrCreateJunctionId(aPt);
            if (isAStart && !wA.startPortId) wA.startPortId = jId;
            if (!isAStart && !wA.endPortId) wA.endPortId = jId;
            union(i, seg.wireIdx);
          }
        }

        const endCand = new Set<WireEndRef>();
        queryGridNeighborhood(wireEndGrid, aPt, endCand);
        for (const epB of endCand) {
          if (epB.wireIdx === i) continue;
          if (distance(aPt, epB.pt) <= SNAP_TOLERANCE) {
            const jId = getOrCreateJunctionId(aPt);
            if (isAStart && !wA.startPortId) wA.startPortId = jId;
            if (!isAStart && !wA.endPortId) wA.endPortId = jId;
            const wB = mod.wires[epB.wireIdx]!;
            if (epB.isStart && !wB.startPortId) wB.startPortId = jId;
            if (!epB.isStart && !wB.endPortId) wB.endPortId = jId;
            union(i, epB.wireIdx);
          }
        }
      }
    }

    // Union wires that connect to the same wireless Data Label / XNode net
    if (wirelessNetMap.size > 0) {
      const wiresByPort = new Map<string, number[]>();
      for (let i = 0; i < nWires; i++) {
        for (const pid of mod.wires[i]!.connectedPortIds) {
          let list = wiresByPort.get(pid);
          if (!list) {
            list = [];
            wiresByPort.set(pid, list);
          }
          list.push(i);
        }
      }
      for (const [, portSet] of wirelessNetMap.entries()) {
        if (portSet.size < 2) continue;
        let firstWireIdx = -1;
        for (const pid of portSet) {
          const matching = wiresByPort.get(pid);
          if (!matching) continue;
          for (const wi of matching) {
            if (firstWireIdx < 0) firstWireIdx = wi;
            else union(firstWireIdx, wi);
          }
        }
      }
    }

    const groupPorts = new Map<number, Set<string>>();
    for (let i = 0; i < nWires; i++) {
      const root = find(i);
      let set = groupPorts.get(root);
      if (!set) {
        set = new Set<string>();
        groupPorts.set(root, set);
      }
      for (const pid of mod.wires[i]!.connectedPortIds) {
        set.add(pid);
      }
    }
    for (let i = 0; i < nWires; i++) {
      const root = find(i);
      mod.wires[i]!.connectedPortIds = Array.from(groupPorts.get(root)!);
    }
  }

  if (rawJunctions.length > 0) {
    mod.junctions = rawJunctions;
  }
}

/**
 * Parses a PSCAD `.pswx` workspace file into a typed `PswxWorkspace` structure.
 */
export function parsePswx(xmlContent: string): PswxWorkspace {
  const doc = parsePscadXmlDocument(xmlContent);
  if (!doc.root) {
    throw new Error("PSCAD .pswx workspace XML has no root element");
  }
  const root = doc.root;
  const projects: PswxProjectEntry[] = [];
  const rawExtraXml: string[] = [];
  let activeProject: string | undefined = attr(root, "active") || attr(root, "active_project") || undefined;

  function parseProjectNode(el: XmlElement): PswxProjectEntry {
    const name = attr(el, "name") || attr(el, "id") || "";
    const typeRaw = (attr(el, "type") || "case").toLowerCase();
    const type: "case" | "library" = typeRaw.includes("lib") ? "library" : "case";
    const filepath = attr(el, "filepath") || attr(el, "path") || "";
    const isActive = attr(el, "active") === "true" || attr(el, "active") === "1";
    const deps: PswxDependency[] = [];

    const walkDeps = (node: XmlElement) => {
      for (const ch of node.children) {
        const ct = ch.name.toLowerCase();
        if (ct === "dependency" || ct === "reference" || (ct === "param" && attr(ch, "filepath"))) {
          deps.push({
            name: attr(ch, "name") || attr(ch, "id") || "",
            filepath: attr(ch, "filepath") || attr(ch, "value") || "",
          });
        } else {
          walkDeps(ch);
        }
      }
    };
    walkDeps(el);

    if (isActive && name && !activeProject) activeProject = name;
    return {
      name,
      type,
      filepath,
      ...(isActive ? { active: true } : {}),
      ...(deps.length > 0 ? { dependencies: deps } : {}),
    };
  }

  for (const child of root.children) {
    const ct = child.name.toLowerCase();
    if (ct === "projects") {
      for (const pel of child.children) {
        if (pel.name.toLowerCase() === "project") {
          projects.push(parseProjectNode(pel));
        }
      }
    } else if (ct === "project") {
      projects.push(parseProjectNode(child));
    } else {
      rawExtraXml.push(xmlContent.slice(child.start, child.end));
    }
  }

  return {
    ...(attr(root, "name") ? { name: attr(root, "name") } : {}),
    ...(attr(root, "version") ? { version: attr(root, "version") } : {}),
    projects,
    ...(activeProject ? { activeProject } : {}),
    ...(rawExtraXml.length > 0 ? { rawExtraXml } : {}),
  };
}

/**
 * Resolves flat solver variable names to hierarchical PSCAD-style paths.
 * Example: 'i_CB1_a' -> 'Main:CB1:i'
 *
 * @param flatName The flat variable name produced by the solver (e.g., 'i_CB1_a', 'v_Bus1_a', 'i_Branch1')
 * @param project Optional parsed PSCAD project for component/bus identity resolution
 * @param defaultModule Default root module name (defaults to "Main")
 */
export function resolvePscadHierarchicalPath(
  flatName: string,
  project?: PscxProject,
  defaultModule: string = "Main",
): string {
  if (!flatName) return "";

  // 1. Identify signal prefix kind (v: voltage, i: current, etc.)
  const match = /^(v|i|sig)_([a-zA-Z0-9_]+?)(?:_([abcABC]))?$/.exec(flatName);
  if (!match) {
    // If not matching typical v_... or i_..., format with default module if not already prefixed
    return flatName.includes(":") ? flatName : `${defaultModule}:${flatName}`;
  }

  const [, kind, rawEntity, phase] = match;
  let moduleName = defaultModule;
  let entityName = rawEntity!;

  // 2. Check if rawEntity contains a qualified module prefix (e.g., SubMod_Cmp)
  if (project) {
    const rootMod = project.rootModule;
    const findComponentOrBus = (mod: PscxModule, idOrName: string) => {
      return (
        mod.components.find((c) => c.id === idOrName || c.instanceName === idOrName) ||
        mod.buses.find((b) => b.id === idOrName || b.name === idOrName)
      );
    };

    // Check if directly in root module
    const rootEntity = findComponentOrBus(rootMod, rawEntity!);
    if (rootEntity) {
      moduleName = rootMod.name || defaultModule;
      entityName = rootEntity.id;
    } else {
      // Check submodules
      for (const [subName, subMod] of project.subModules) {
        if (rawEntity!.startsWith(`${subName}_`)) {
          const subEntityId = rawEntity!.slice(subName.length + 1);
          const found = findComponentOrBus(subMod, subEntityId);
          if (found) {
            moduleName = `${defaultModule}:${subName}`;
            entityName = found.id;
            break;
          }
        }
      }
    }
  }

  const signalQuantity = kind!.toLowerCase();
  const phaseSuffix = phase && phase.toLowerCase() !== "a" ? `:${phase.toLowerCase()}` : "";
  // If user requested 'i_CB1_a' -> 'Main:CB1:i' exactly without phase or matching phase:
  const result = phase
    ? `${moduleName}:${entityName}:${signalQuantity}${phaseSuffix}`
    : `${moduleName}:${entityName}:${signalQuantity}`;
  return result;
}
