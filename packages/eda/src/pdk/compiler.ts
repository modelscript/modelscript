// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseGdsii, type GdsiiElement, type GdsiiStructure } from "@modelscript/gdsii";
import type { LefPinRect } from "../formats/lef-def.js";
import type { LibertyCell, LibertyLibrary, LibertyPin, LibertyTimingArc, NldmTable2D } from "../formats/liberty.js";
import {
  encodeMsgdsArchive,
  encodeMslef,
  encodeMslibArchive,
  sha256HexSync,
  type PdkFootprintCell,
  type PdkTrackFootprints,
} from "./binary-codecs.js";
import {
  BUILTIN_PDK_MANIFESTS,
  SKY130A_STDCELL_MAP,
  type PdkCornerManifest,
  type PdkHardMacroMetadata,
  type PdkHardMacroObsLayerSummary,
  type PdkHardMacroPinGeometry,
  type PdkHardMacroRectDb,
  type PdkManifest,
  type PdkPhysicalCellCatalog,
  type PdkStdCellMapping,
  type PdkTrackManifest,
} from "./manifest.js";
import { encodeMspdkContainer } from "./mspdk-container.js";
import { MemoryPdkProvider } from "./provider.js";
import { runRtlToGdsiiTapeoutWithPdk } from "./tapeout-pdk.js";

export interface CompilePdkOptions {
  inputDir: string;
  outputDir: string;
  pdkId: string;
  version?: string | undefined;
  s3Url?: string | undefined;
  githubUrl?: string | undefined;
  selfCheck?: boolean | undefined;
  /** Also emit a self-contained single-file `<pdkId>.mspdk` archive (default: false). */
  singleFile?: boolean | undefined;
  /** Optional override for compiled track classification (`"stdcell"` | `"sram"` | `"io"`). */
  macroKind?: "stdcell" | "sram" | "io" | undefined;
  /** Optional predicate or RegExp restricting which LEF/Liberty/GDSII cells are compiled into the output. */
  cellFilter?: ((cellName: string) => boolean) | RegExp | undefined;
  /** Compact `CLASS BLOCK` / SRAM GDSII macros into self-contained pin+boundary+OBS shapes (default: true). */
  compactHardMacros?: boolean | undefined;
}

interface CompilerFsLike {
  existsSync(p: string): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  readFileSync(p: string, encoding?: string): string | Uint8Array;
  writeFileSync(p: string, data: string | Uint8Array): void;
  readdirSync(p: string, opts?: { withFileTypes?: boolean }): Array<{ name: string; isDirectory(): boolean }>;
}

interface CompilerPathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  basename(p: string, ext?: string): string;
}

interface DetailedLefMacro {
  name: string;
  className?: string | undefined;
  widthUm: number;
  heightUm: number;
  pins: string[];
  pinDirections: Record<string, "INPUT" | "OUTPUT" | "INOUT">;
  pinRects: Record<string, LefPinRect[]>;
  obsRects: LefPinRect[];
}

const LEF_LAYER_TO_SKY130_GDS: Record<string, { layer: number; datatype: number }> = {
  li1: { layer: 67, datatype: 20 },
  met1: { layer: 68, datatype: 20 },
  m1: { layer: 68, datatype: 20 },
  metal1: { layer: 68, datatype: 20 },
  met2: { layer: 69, datatype: 20 },
  m2: { layer: 69, datatype: 20 },
  metal2: { layer: 69, datatype: 20 },
  met3: { layer: 70, datatype: 20 },
  m3: { layer: 70, datatype: 20 },
  metal3: { layer: 70, datatype: 20 },
  met4: { layer: 71, datatype: 20 },
  m4: { layer: 71, datatype: 20 },
  metal4: { layer: 71, datatype: 20 },
  met5: { layer: 72, datatype: 20 },
  m5: { layer: 72, datatype: 20 },
  metal5: { layer: 72, datatype: 20 },
};

function getBuiltin<T>(specifier: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  return proc?.getBuiltinModule?.(specifier) as T | undefined;
}

function collectFilesRecursive(fs: CompilerFsLike, path: CompilerPathLike, dir: string, ext: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFilesRecursive(fs, path, full, ext));
    else if (ent.name.toLowerCase().endsWith(ext)) out.push(full);
  }
  return out.sort();
}

function makeCellPredicate(filter?: CompilePdkOptions["cellFilter"]): (name: string) => boolean {
  if (!filter) return () => true;
  if (typeof filter === "function") return filter;
  return (name: string) => filter.test(name);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Parses LEF macros including bus-indexed pin names (`din0[0]`) and `OBS` routing blockage halos. */
function parseLefMacroDetails(
  text: string,
  includeCell: (name: string) => boolean,
): { databaseMicrons: number; macros: Record<string, DetailedLefMacro> } {
  const dbMatch = /DATABASE\s+MICRONS\s+([0-9.]+)/i.exec(text);
  const databaseMicrons = dbMatch ? Number.parseFloat(dbMatch[1]!) : 1000;
  const macros: Record<string, DetailedLefMacro> = {};

  const lines = text.split(/\r?\n/);
  let curMacro: DetailedLefMacro | null = null;
  let curMacroIncluded = false;
  let curPin: string | null = null;
  let inPort = false;
  let inObs = false;
  let curLayer = "li1";

  const pushRects = (line: string, target: LefPinRect[]) => {
    const layM = /\bLAYER\s+(\S+)/i.exec(line);
    if (layM) curLayer = layM[1]!;
    const rectRe = /\bRECT\s+(-?[0-9.]+)\s+(-?[0-9.]+)\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rectRe.exec(line)) !== null) {
      target.push({
        layer: curLayer,
        x0Um: Number.parseFloat(rm[1]!),
        y0Um: Number.parseFloat(rm[2]!),
        x1Um: Number.parseFloat(rm[3]!),
        y1Um: Number.parseFloat(rm[4]!),
      });
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (!curMacro) {
      const m = /^MACRO\s+(\S+)$/i.exec(line);
      if (m) {
        const name = m[1]!;
        curMacroIncluded = includeCell(name);
        curMacro = {
          name,
          widthUm: 0,
          heightUm: 0,
          pins: [],
          pinDirections: {},
          pinRects: {},
          obsRects: [],
        };
        curPin = null;
        inPort = false;
        inObs = false;
      }
      continue;
    }

    if (curPin) {
      if (inPort) {
        if (/^END\b/i.test(line)) {
          inPort = false;
        } else if (curMacroIncluded) {
          const arr = curMacro.pinRects[curPin] ?? [];
          pushRects(line, arr);
          if (arr.length > 0) curMacro.pinRects[curPin] = arr;
        }
        continue;
      }
      const endPinM = new RegExp(`^END\\s+${escapeRegExp(curPin)}(?:\\s*;?|\\s*$)`, "i").exec(line);
      if (endPinM) {
        curPin = null;
        continue;
      }
      if (/^PORT\b/i.test(line)) {
        inPort = true;
        curLayer = "li1";
        continue;
      }
      if (curMacroIncluded) {
        const dirM = /^DIRECTION\s+(INPUT|OUTPUT|INOUT)\b/i.exec(line);
        if (dirM) curMacro.pinDirections[curPin] = dirM[1]!.toUpperCase() as "INPUT" | "OUTPUT" | "INOUT";
      }
      continue;
    }

    if (inObs) {
      if (/^END\b/i.test(line)) {
        inObs = false;
      } else if (curMacroIncluded) {
        pushRects(line, curMacro.obsRects);
      }
      continue;
    }

    const endMacroM = new RegExp(`^END\\s+${escapeRegExp(curMacro.name)}(?:\\s*;?|\\s*$)`, "i").exec(line);
    if (endMacroM) {
      if (curMacroIncluded) {
        macros[curMacro.name] = curMacro;
      }
      curMacro = null;
      curMacroIncluded = false;
      continue;
    }

    if (!curMacroIncluded) continue;

    const clsM = /^CLASS\s+(\S+)/i.exec(line);
    if (clsM) {
      curMacro.className = clsM[1]!.toUpperCase();
      continue;
    }
    const sizeM = /^SIZE\s+([0-9.]+)\s+BY\s+([0-9.]+)/i.exec(line);
    if (sizeM) {
      curMacro.widthUm = Number.parseFloat(sizeM[1]!);
      curMacro.heightUm = Number.parseFloat(sizeM[2]!);
      continue;
    }
    const pinM = /^PIN\s+(\S+)$/i.exec(line);
    if (pinM) {
      curPin = pinM[1]!;
      curMacro.pins.push(curPin);
      continue;
    }
    if (/^OBS\b/i.test(line)) {
      inObs = true;
      curLayer = "met1";
      continue;
    }
  }

  return { databaseMicrons, macros };
}

function extractBalancedBlock(text: string, openBraceIdx: number): { body: string; endIdx: number } {
  let depth = 0;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { body: text.slice(openBraceIdx + 1, i), endIdx: i };
    }
  }
  return { body: text.slice(openBraceIdx + 1), endIdx: text.length - 1 };
}

function parseNumList(str: string): number[] {
  return str
    .replace(/["\\]/g, " ")
    .split(/[,\s]+/)
    .map((s) => Number.parseFloat(s))
    .filter((n) => Number.isFinite(n));
}

function parseNldmBlockClean(body: string, capUnitFf: number, scaleIndex2: boolean): NldmTable2D | undefined {
  const ix1Match = /index_1\s*\(\s*([^)]+)\)/.exec(body);
  const ix2Match = /index_2\s*\(\s*([^)]+)\)/.exec(body);
  const valMatch = /values\s*\(([\s\S]*?)\)\s*;/.exec(body);
  if (!valMatch?.[1]) return undefined;

  const index1 = ix1Match?.[1] ? parseNumList(ix1Match[1]) : [0.05];
  const rawIndex2 = ix2Match?.[1] ? parseNumList(ix2Match[1]) : [10];
  const index2 = scaleIndex2 && capUnitFf !== 1 ? rawIndex2.map((v) => v * capUnitFf) : rawIndex2;

  const rowStrings = [...valMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  const values = rowStrings.map((row) => parseNumList(row));
  if (values.length === 0) {
    const flat = parseNumList(valMatch[1]);
    if (flat.length > 0) values.push(flat);
  }
  return { index1, index2, values };
}

function parsePinTimingsClean(pinBody: string, capUnitFf: number): LibertyTimingArc[] {
  const timings: LibertyTimingArc[] = [];
  const timRe = /\btiming\s*\(\s*\)\s*\{/g;
  let tm: RegExpExecArray | null;
  while ((tm = timRe.exec(pinBody)) !== null) {
    const tBrace = tm.index + tm[0].length - 1;
    const { body: timBody, endIdx: tEnd } = extractBalancedBlock(pinBody, tBrace);
    timRe.lastIndex = tEnd + 1;

    const relMatch = /\brelated_pin\s*:\s*"?([^";\s]+)"?/.exec(timBody);
    const typeMatch = /\btiming_type\s*:\s*"?([^";\s]+)"?/.exec(timBody);
    const timingType = typeMatch?.[1];
    const arc: LibertyTimingArc = {
      relatedPin: relMatch?.[1] ?? "",
      timingType,
    };

    const tableKeys = [
      ["cell_rise", "cellRise", true],
      ["cell_fall", "cellFall", true],
      ["rise_transition", "riseTransition", true],
      ["fall_transition", "fallTransition", true],
      ["setup_rising", "setupRising", false],
      ["hold_rising", "holdRising", false],
    ] as const;

    for (const [libKey, propKey, isLoadTable] of tableKeys) {
      const tblRe = new RegExp(`\\b${libKey}\\s*\\([^)]*\\)\\s*\\{`);
      const km = tblRe.exec(timBody);
      if (km) {
        const kBrace = km.index + km[0].length - 1;
        const { body: tblBody } = extractBalancedBlock(timBody, kBrace);
        arc[propKey] = parseNldmBlockClean(tblBody, capUnitFf, isLoadTable);
      }
    }

    // Open-source foundry Liberty files (Sky130, OpenRAM) encode setup/hold tables via rise_constraint / fall_constraint
    if (!arc.setupRising || !arc.holdRising) {
      const rcRe = /\b(?:rise_constraint|fall_constraint)\s*\([^)]*\)\s*\{/;
      const rcm = rcRe.exec(timBody);
      if (rcm) {
        const kBrace = rcm.index + rcm[0].length - 1;
        const { body: tblBody } = extractBalancedBlock(timBody, kBrace);
        const tbl = parseNldmBlockClean(tblBody, capUnitFf, false);
        if (tbl) {
          if (timingType?.startsWith("setup") && !arc.setupRising) arc.setupRising = tbl;
          else if (timingType?.startsWith("hold") && !arc.holdRising) arc.holdRising = tbl;
        }
      }
    }

    timings.push(arc);
  }
  return timings;
}

/**
 * Clean Liberty parser for upstream foundry `.lib` files: handles quoted attributes,
 * `"pf"` -> `fF` load unit scaling (including NLDM `index_2`), `rise_constraint`/`fall_constraint`
 * sequential arcs, and `bus(...)` blocks in OpenRAM SRAM libraries.
 */
function parseLibertyClean(text: string, includeCell: (name: string) => boolean): LibertyLibrary {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const libMatch = /library\s*\(\s*"?([^")]+)"?\s*\)\s*\{/.exec(clean);
  const libName = libMatch?.[1]?.trim() ?? "custom_liberty";
  const nomVMatch = /nom_voltage\s*:\s*([0-9.]+)/.exec(clean);
  const nomTMatch = /nom_temperature\s*:\s*([0-9.-]+)/.exec(clean);
  const capMatch = /capacitive_load_unit\s*\(\s*([0-9.]+)\s*,\s*"?([a-zA-Z]+)"?\s*\)/.exec(clean);

  let capUnitFf = 1;
  if (capMatch) {
    const val = Number.parseFloat(capMatch[1]!) || 1;
    const unit = capMatch[2]!.toLowerCase();
    capUnitFf = unit === "pf" ? val * 1000 : val;
  }

  const cells: Record<string, LibertyCell> = {};
  const cellRe = /\bcell\s*\(\s*"?([^")]+)"?\s*\)\s*\{/g;
  let cm: RegExpExecArray | null;
  while ((cm = cellRe.exec(clean)) !== null) {
    const cellName = cm[1]!.trim();
    const braceIdx = cm.index + cm[0].length - 1;
    const { body: cellBody, endIdx } = extractBalancedBlock(clean, braceIdx);
    cellRe.lastIndex = endIdx + 1;
    if (!includeCell(cellName)) continue;

    const areaMatch = /\barea\s*:\s*([0-9.]+)/.exec(cellBody);
    const leakMatch = /\bcell_leakage_power\s*:\s*([0-9.eE+-]+)/.exec(cellBody);
    const pins: Record<string, LibertyPin> = {};

    // Parse bus(...) blocks first (OpenRAM SRAMs wrap pin(bus[W:0]) inside bus(name))
    const busRe = /\bbus\s*\(\s*"?([^")]+)"?\s*\)\s*\{/g;
    let bm: RegExpExecArray | null;
    while ((bm = busRe.exec(cellBody)) !== null) {
      const busName = bm[1]!.trim();
      const bBrace = bm.index + bm[0].length - 1;
      const { body: busBody, endIdx: bEnd } = extractBalancedBlock(cellBody, bBrace);
      busRe.lastIndex = bEnd + 1;

      const dirMatch = /\bdirection\s*:\s*"?(input|output|inout)"?\b/i.exec(busBody);
      const capPinMatch = /\bcapacitance\s*:\s*([0-9.eE+-]+)/.exec(busBody);
      const isClk = /\bclock\s*:\s*"?true"?\b/i.test(busBody);
      const timings = parsePinTimingsClean(busBody, capUnitFf);
      pins[busName] = {
        name: busName,
        direction: (dirMatch?.[1]?.toLowerCase() as "input" | "output" | "inout" | undefined) ?? "input",
        capacitanceFf: capPinMatch ? Number.parseFloat(capPinMatch[1]!) * capUnitFf : 2.0,
        isClock: isClk || undefined,
        timings,
      };
    }

    const pinRe = /\bpin\s*\(\s*"?([^")]+)"?\s*\)\s*\{/g;
    let pm: RegExpExecArray | null;
    while ((pm = pinRe.exec(cellBody)) !== null) {
      const pinName = pm[1]!.trim();
      const pBrace = pm.index + pm[0].length - 1;
      const { body: pinBody, endIdx: pEnd } = extractBalancedBlock(cellBody, pBrace);
      pinRe.lastIndex = pEnd + 1;

      const dirMatch = /\bdirection\s*:\s*"?(input|output|inout)"?\b/i.exec(pinBody);
      const capPinMatch = /\bcapacitance\s*:\s*([0-9.eE+-]+)/.exec(pinBody);
      const isClk = /\bclock\s*:\s*"?true"?\b/i.test(pinBody);
      const timings = parsePinTimingsClean(pinBody, capUnitFf);
      pins[pinName] = {
        name: pinName,
        direction: (dirMatch?.[1]?.toLowerCase() as "input" | "output" | "inout" | undefined) ?? "input",
        capacitanceFf: capPinMatch ? Number.parseFloat(capPinMatch[1]!) * capUnitFf : 2.0,
        isClock: isClk || undefined,
        timings,
      };
    }

    cells[cellName] = {
      name: cellName,
      areaUm2: areaMatch ? Number.parseFloat(areaMatch[1]!) : 2.0,
      leakagePowerNw: leakMatch ? Number.parseFloat(leakMatch[1]!) : 1.0,
      pins,
    };
  }

  return {
    name: libName,
    timeUnitNs: 1,
    capUnitFf,
    nominalVoltageV: nomVMatch ? Number.parseFloat(nomVMatch[1]!) : 1.8,
    nominalTempC: nomTMatch ? Number.parseFloat(nomTMatch[1]!) : 25,
    cells,
  };
}

function buildCompactHardMacroGds(
  macro: DetailedLefMacro,
  gdsStruct: GdsiiStructure | undefined,
  dbUnitToUm: number,
): GdsiiStructure {
  const elements: GdsiiElement[] = [];
  const wDb = Math.round(macro.widthUm / dbUnitToUm);
  const hDb = Math.round(macro.heightUm / dbUnitToUm);

  if (gdsStruct) {
    // Keep PR boundary (235/4), nwell/areaid (64/*, 81/*), and pin shapes/labels (datatype 5) without dangling SREFs
    for (const el of gdsStruct.elements) {
      if (el.kind === "sref" || el.kind === "aref") continue;
      if (el.kind === "text") {
        elements.push(el);
      } else if (el.kind === "boundary") {
        const isMetaOrPin =
          el.layer === 235 || el.layer === 81 || el.layer === 64 || el.datatype === 5 || el.datatype === 0;
        if (isMetaOrPin) elements.push(el);
      }
    }
  }

  if (!elements.some((el) => el.kind === "boundary" && el.layer === 235)) {
    elements.push({
      kind: "boundary",
      layer: 235,
      datatype: 4,
      xy: [
        { x: 0, y: 0 },
        { x: wDb, y: 0 },
        { x: wDb, y: hDb },
        { x: 0, y: hDb },
        { x: 0, y: 0 },
      ],
    });
  }

  // Emit LEF OBS routing blockage halo rectangles on native metal layers
  for (const obs of macro.obsRects) {
    const mapped = LEF_LAYER_TO_SKY130_GDS[obs.layer.toLowerCase()] ?? { layer: 68, datatype: 20 };
    const x0 = Math.round(Math.min(obs.x0Um, obs.x1Um) / dbUnitToUm);
    const y0 = Math.round(Math.min(obs.y0Um, obs.y1Um) / dbUnitToUm);
    const x1 = Math.round(Math.max(obs.x0Um, obs.x1Um) / dbUnitToUm);
    const y1 = Math.round(Math.max(obs.y0Um, obs.y1Um) / dbUnitToUm);
    elements.push({
      kind: "boundary",
      layer: mapped.layer,
      datatype: mapped.datatype,
      xy: [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
        { x: x0, y: y0 },
      ],
    });
  }

  // Ensure every LEF pin also has a labeled port pad if GDS had none
  if (!elements.some((el) => el.kind === "text")) {
    for (const [pName, rects] of Object.entries(macro.pinRects)) {
      const r = rects[0];
      if (!r) continue;
      const mapped = LEF_LAYER_TO_SKY130_GDS[r.layer.toLowerCase()] ?? { layer: 71, datatype: 5 };
      const x0 = Math.round(Math.min(r.x0Um, r.x1Um) / dbUnitToUm);
      const y0 = Math.round(Math.min(r.y0Um, r.y1Um) / dbUnitToUm);
      const x1 = Math.round(Math.max(r.x0Um, r.x1Um) / dbUnitToUm);
      const y1 = Math.round(Math.max(r.y0Um, r.y1Um) / dbUnitToUm);
      elements.push({
        kind: "boundary",
        layer: mapped.layer,
        datatype: 5,
        xy: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
          { x: x0, y: y0 },
        ],
      });
      elements.push({
        kind: "text",
        layer: mapped.layer,
        texttype: 5,
        xy: { x: Math.round((x0 + x1) * 0.5), y: Math.round((y0 + y1) * 0.5) },
        string: pName,
      });
    }
  }

  return { name: macro.name, elements };
}

function buildHardMacroMetadata(macro: DetailedLefMacro, dbUnitToUm: number): PdkHardMacroMetadata {
  const widthDb = Math.round(macro.widthUm / dbUnitToUm);
  const heightDb = Math.round(macro.heightUm / dbUnitToUm);
  const pins: Record<string, PdkHardMacroPinGeometry> = {};
  for (const pName of macro.pins) {
    const rects = (macro.pinRects[pName] ?? []).map((r) => ({
      layer: r.layer,
      x0Db: Math.round(Math.min(r.x0Um, r.x1Um) / dbUnitToUm),
      y0Db: Math.round(Math.min(r.y0Um, r.y1Um) / dbUnitToUm),
      x1Db: Math.round(Math.max(r.x0Um, r.x1Um) / dbUnitToUm),
      y1Db: Math.round(Math.max(r.y0Um, r.y1Um) / dbUnitToUm),
    }));
    pins[pName] = {
      direction: macro.pinDirections[pName],
      rects,
    };
  }

  const obstructions: PdkHardMacroRectDb[] = [];
  const obsBoundsByLayer: Record<string, PdkHardMacroObsLayerSummary> = {};
  for (const r of macro.obsRects) {
    const x0Db = Math.round(Math.min(r.x0Um, r.x1Um) / dbUnitToUm);
    const y0Db = Math.round(Math.min(r.y0Um, r.y1Um) / dbUnitToUm);
    const x1Db = Math.round(Math.max(r.x0Um, r.x1Um) / dbUnitToUm);
    const y1Db = Math.round(Math.max(r.y0Um, r.y1Um) / dbUnitToUm);
    obstructions.push({ layer: r.layer, x0Db, y0Db, x1Db, y1Db });

    const prev = obsBoundsByLayer[r.layer];
    if (!prev) {
      obsBoundsByLayer[r.layer] = { x0Db, y0Db, x1Db, y1Db, rectCount: 1 };
    } else {
      prev.x0Db = Math.min(prev.x0Db, x0Db);
      prev.y0Db = Math.min(prev.y0Db, y0Db);
      prev.x1Db = Math.max(prev.x1Db, x1Db);
      prev.y1Db = Math.max(prev.y1Db, y1Db);
      prev.rectCount += 1;
    }
  }

  return {
    name: macro.name,
    className: macro.className,
    widthUm: macro.widthUm,
    heightUm: macro.heightUm,
    widthDb,
    heightDb,
    pins,
    obstructions,
    ...(Object.keys(obsBoundsByLayer).length > 0 ? { obsBoundsByLayer } : {}),
  };
}

function detectPhysicalCellsAndMultiDrive(
  fpCells: Record<string, PdkFootprintCell>,
  baseStdCellMap: PdkTrackManifest["stdCellMap"],
): {
  physicalCells: PdkPhysicalCellCatalog | undefined;
  multiDriveMap: PdkTrackManifest["multiDriveMap"];
} {
  const names = Object.keys(fpCells).sort();
  const physicalCells: PdkPhysicalCellCatalog = {
    fill: names.filter((n) => /(?:__|_)fill_?\d+$|(?:__|_)fill$/i.test(n)),
    decap: names.filter((n) => /(?:__|_)decap_?\d+$|(?:__|_)fillcap_?\d+$/i.test(n)),
    diode: names.filter((n) => /(?:__|_)diode_?\d*$|(?:__|_)antenna/i.test(n)),
    tap: names.filter((n) => /(?:__|_)tap|filltie/i.test(n)),
    tie: names.filter((n) => /(?:__|_)conb_?\d*$|(?:__|_)tie(?:hi|lo|[hl])(?:_\d+)?$/i.test(n)),
    clkbuf: names.filter((n) => /(?:__|_)clkbuf_?\d+$/i.test(n)),
  };
  const hasPhysical =
    physicalCells.fill.length +
      physicalCells.decap.length +
      physicalCells.diode.length +
      physicalCells.tap.length +
      physicalCells.tie.length +
      physicalCells.clkbuf.length >
    0;

  const multiDriveMap: Record<string, Partial<Record<"x1" | "x2" | "x4", PdkStdCellMapping>>> = {};
  for (const [canonKey, mapping] of Object.entries(baseStdCellMap)) {
    if (!mapping) continue;
    const stemMatch = /^(.*)_([1248]|16)$/.exec(mapping.foundryCell);
    if (!stemMatch) continue;
    const stem = stemMatch[1]!;
    const familyKey = canonKey.replace(/_X\d+$/, "");
    const variants: Partial<Record<"x1" | "x2" | "x4", PdkStdCellMapping>> = {};
    for (const [drvKey, suffix] of [
      ["x1", "1"],
      ["x2", "2"],
      ["x4", "4"],
    ] as const) {
      const candidate = `${stem}_${suffix}`;
      if (fpCells[candidate]) {
        variants[drvKey] = {
          foundryCell: candidate,
          ...(mapping.pinMap ? { pinMap: mapping.pinMap } : {}),
        };
      }
    }
    if (Object.keys(variants).length > 1) {
      multiDriveMap[familyKey] = variants;
    }
  }

  return {
    physicalCells: hasPhysical ? physicalCells : undefined,
    multiDriveMap: Object.keys(multiDriveMap).length > 0 ? multiDriveMap : undefined,
  };
}

function normalizeCornerId(trackId: string, rawBase: string, macroNames: ReadonlySet<string>): string {
  if (rawBase.startsWith(`${trackId}__`)) {
    return rawBase.slice(trackId.length + 2);
  }
  for (const mName of macroNames) {
    if (rawBase.startsWith(`${mName}_`)) {
      return rawBase.slice(mName.length + 1);
    }
  }
  return rawBase;
}

function selectPinCoordinate(
  rects: readonly LefPinRect[],
  hDb: number,
  siteWidthDb: number,
  dbUnitToUm: number,
  isPowerPin: boolean,
  isClearInteriorM1: (cx: number, cy: number) => boolean,
): { xDb: number; yDb: number } {
  const snap5 = (v: number): number => Math.round(v / 5) * 5;
  const findTrackInRange = (lo: number, hi: number, target: number, minRailClear = 0): number | null => {
    if (lo > hi || siteWidthDb <= 0) return null;
    const kMin = Math.ceil(lo / siteWidthDb);
    const kMax = Math.floor(hi / siteWidthDb);
    let bestCoord: number | null = null;
    let bestDist = Infinity;
    for (let k = kMin; k <= kMax; k++) {
      const coord = k * siteWidthDb;
      if (minRailClear > 0 && (coord < minRailClear || hDb - coord < minRailClear)) continue;
      const d = Math.abs(coord - target);
      if (d < bestDist) {
        bestDist = d;
        bestCoord = coord;
      }
    }
    return bestCoord;
  };

  let best = { px: 0, py: 0, score: -Infinity };
  for (const r of rects) {
    const x0 = Math.round(Math.min(r.x0Um, r.x1Um) / dbUnitToUm);
    const x1 = Math.round(Math.max(r.x0Um, r.x1Um) / dbUnitToUm);
    const y0 = Math.round(Math.min(r.y0Um, r.y1Um) / dbUnitToUm);
    const y1 = Math.round(Math.max(r.y0Um, r.y1Um) / dbUnitToUm);
    const fitsX = x1 - x0 >= 170;
    const fitsY = y1 - y0 >= 170;
    const xLo = fitsX ? snap5(x0 + 85) : snap5(x0);
    const xHi = fitsX ? snap5(x1 - 85) : snap5(x1);
    const yLo = fitsY ? snap5(y0 + 85) : snap5(y0);
    const yHi = fitsY ? snap5(y1 - 85) : snap5(y1);
    const midX = snap5((x0 + x1) * 0.5);
    const midY = snap5((y0 + y1) * 0.5);
    const snappedX = findTrackInRange(xLo, xHi, midX);
    const px = snappedX ?? Math.max(xLo, Math.min(xHi, midX));

    let safeYLo = yLo;
    let safeYHi = yHi;
    if (!isPowerPin && hDb > 1000) {
      const cLo = Math.max(yLo, 495);
      const cHi = Math.min(yHi, hDb - 495);
      if (cLo <= cHi) {
        safeYLo = cLo;
        safeYHi = cHi;
      }
    }
    const candsY: number[] = [];
    const snappedY = findTrackInRange(safeYLo, safeYHi, midY, isPowerPin || hDb <= 1000 ? 0 : 495);
    if (snappedY !== null) candsY.push(snappedY);
    candsY.push(Math.max(safeYLo, Math.min(safeYHi, midY)), snap5((safeYLo + safeYHi) * 0.5), safeYLo, safeYHi);
    for (let y = safeYLo; y <= safeYHi; y += 50) candsY.push(snap5(y));

    let bestPy = candsY[0]!;
    let bestPtScore = -Infinity;
    for (const cy of candsY) {
      const railOk = isPowerPin || (cy >= 495 && cy <= hDb - 495) ? 200 : 0;
      const m1Ok = isPowerPin || isClearInteriorM1(px, cy) ? 300 : 0;
      const trackYOk = siteWidthDb > 0 && cy % siteWidthDb === 0 ? 150 : 0;
      const s = railOk + m1Ok + trackYOk - Math.abs(cy - midY) * 1e-4;
      if (s > bestPtScore) {
        bestPtScore = s;
        bestPy = cy;
      }
    }
    const layerBonus = r.layer.toLowerCase() === "li1" || r.layer.toLowerCase() === "met1" ? 10 : 0;
    const areaBonus = (x1 - x0) * (y1 - y0) * 1e-6;
    const score = (fitsX && fitsY ? 100 : 0) + (snappedX !== null ? 150 : 0) + bestPtScore + layerBonus + areaBonus;
    if (score > best.score) best = { px, py: bestPy, score };
  }
  return { xDb: best.px, yDb: best.py };
}

/**
 * Compiles an upstream open-source PDK tree (LEF, Liberty, GDSII) into compact,
 * byte-range-indexed `.mslef`, `.mslib`, and `.msgds` blobs plus `pdk-manifest.json`
 * configured with S3-compatible and GitHub Releases mirrors.
 */
export async function compilePdkDirectory(opts: CompilePdkOptions): Promise<PdkManifest> {
  const fs = getBuiltin<CompilerFsLike>("node:fs");
  const path = getBuiltin<CompilerPathLike>("node:path");
  if (!fs || !path) {
    throw new Error("compilePdkDirectory requires a Node.js host environment.");
  }

  const inDir = path.resolve(opts.inputDir);
  const outDir = path.resolve(opts.outputDir);
  fs.mkdirSync(outDir, { recursive: true });

  const basePreset = BUILTIN_PDK_MANIFESTS[opts.pdkId] ?? BUILTIN_PDK_MANIFESTS["sky130A"]!;
  const tracksDir = fs.existsSync(path.join(inDir, "tracks")) ? path.join(inDir, "tracks") : inDir;
  const candidateTrackDirs = fs
    .readdirSync(tracksDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ id: d.name, dir: path.join(tracksDir, d.name) }));

  // Support both `tracks/<trackId>/...` and direct `<inDir>/{lef,lib,gds}` single-track layouts
  const directStdDirs = new Set(["lef", "lib", "gds", "cdl", "mag", "maglef", "spice", "techlef", "verilog"]);
  const hasOnlyStdSubdirs =
    !fs.existsSync(path.join(inDir, "tracks")) &&
    candidateTrackDirs.length > 0 &&
    candidateTrackDirs.every((d) => directStdDirs.has(d.id.toLowerCase()));

  const trackEntries =
    candidateTrackDirs.length > 0 && !hasOnlyStdSubdirs
      ? candidateTrackDirs
      : [{ id: basePreset.tracks[0]?.id ?? opts.pdkId, dir: inDir }];

  const includeCell = makeCellPredicate(opts.cellFilter);
  const compiledTracks: PdkTrackManifest[] = [];
  const memMslef: Record<string, Uint8Array> = {};
  const memMslib: Record<string, Uint8Array> = {};
  const memMsgds: Record<string, Uint8Array> = {};
  let totalRemoteBytes = 0;

  for (const tr of trackEntries) {
    const lefFiles = collectFilesRecursive(fs, path, tr.dir, ".lef");
    const libFiles = collectFilesRecursive(fs, path, tr.dir, ".lib");
    const gdsFiles = [
      ...collectFilesRecursive(fs, path, tr.dir, ".gds"),
      ...collectFilesRecursive(fs, path, tr.dir, ".gds2"),
    ];

    if (lefFiles.length === 0 && libFiles.length === 0 && gdsFiles.length === 0) continue;

    // 1. Parse Tier-2 GDSII structures first so real interior metal1 obstructions guide LEF pin selection
    const structByName = new Map<string, GdsiiStructure>();
    for (const gf of gdsFiles) {
      const raw = fs.readFileSync(gf) as Uint8Array;
      const lib = parseGdsii(new Uint8Array(raw));
      for (const s of lib.structures) {
        if (!structByName.has(s.name)) structByName.set(s.name, s);
      }
    }

    // 2. Compile Tier-1 Footprints (.mslef) & Hard Macro Metadata
    const presetTrack = basePreset.tracks.find((t) => t.id === tr.id) ?? basePreset.tracks[0]!;
    const fpCells: Record<string, PdkFootprintCell> = {};
    const hardMacros: Record<string, PdkHardMacroMetadata> = {};
    const macroDetailsByName = new Map<string, DetailedLefMacro>();
    let siteWidthDb = presetTrack.siteWidthDb;
    let rowHeightDb = presetTrack.rowHeightDb;
    let dbUnitToUm = presetTrack.dbUnitToUm;

    for (const lf of lefFiles) {
      const parsedLef = parseLefMacroDetails(fs.readFileSync(lf, "utf-8") as string, includeCell);
      dbUnitToUm = 1 / Math.max(1, parsedLef.databaseMicrons);
      for (const macro of Object.values(parsedLef.macros)) {
        macroDetailsByName.set(macro.name, macro);
        const wDb = Math.round(macro.widthUm / dbUnitToUm);
        const hDb = Math.round(macro.heightUm / dbUnitToUm);
        const isBlockMacro =
          macro.className === "BLOCK" || opts.macroKind === "sram" || presetTrack.macroKind === "sram";
        if (!isBlockMacro && macro.className !== "PAD") {
          rowHeightDb = Math.max(rowHeightDb, hDb);
        }

        const interiorM1: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
        const gdsStruct = structByName.get(macro.name);
        if (gdsStruct && !isBlockMacro) {
          for (const el of gdsStruct.elements) {
            if (el.kind === "boundary" && el.layer === 68 && el.datatype === 20 && el.xy.length >= 3) {
              let minX = Infinity;
              let maxX = -Infinity;
              let minY = Infinity;
              let maxY = -Infinity;
              for (const p of el.xy) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
              }
              if (maxY <= 240 || minY >= hDb - 240) continue;
              interiorM1.push({ x0: minX, y0: minY, x1: maxX, y1: maxY });
            }
          }
        }
        const isClearInteriorM1 = (cx: number, cy: number): boolean => {
          for (const b of interiorM1) {
            if (cx >= b.x0 - 255 && cx <= b.x1 + 255 && cy >= b.y0 - 255 && cy <= b.y1 + 255) {
              return false;
            }
          }
          return true;
        };

        const pins: PdkFootprintCell["pins"] = {};
        macro.pins.forEach((pName, idx) => {
          const rects = macro.pinRects[pName];
          if (rects && rects.length > 0) {
            const isPowerPin =
              pName === "VPWR" ||
              pName === "VGND" ||
              pName === "VPB" ||
              pName === "VNB" ||
              pName === "vccd1" ||
              pName === "vssd1";
            const pt = selectPinCoordinate(rects, hDb, siteWidthDb, dbUnitToUm, isPowerPin, isClearInteriorM1);
            pins[pName] = { xDb: pt.xDb, yDb: pt.yDb, layer: 5 };
          } else {
            const px = Math.round(((idx + 1) / (macro.pins.length + 1)) * wDb);
            pins[pName] = { xDb: px, yDb: Math.round(hDb * 0.5), layer: 5 };
          }
        });

        fpCells[macro.name] = {
          name: macro.name,
          widthDb: wDb,
          heightDb: hDb,
          areaUm2: Number((macro.widthUm * macro.heightUm).toFixed(4)),
          pins,
        };

        if (isBlockMacro) {
          hardMacros[macro.name] = buildHardMacroMetadata(macro, dbUnitToUm);
        }
      }
    }

    const footprints: PdkTrackFootprints = { siteWidthDb, rowHeightDb, dbUnitToUm, cells: fpCells };
    const mslefBytes = encodeMslef(footprints);
    const mslefFile = `${tr.id}.mslef`;
    const mslefSha256 = sha256HexSync(mslefBytes);
    fs.writeFileSync(path.join(outDir, mslefFile), mslefBytes);
    memMslef[tr.id] = mslefBytes;
    totalRemoteBytes += mslefBytes.byteLength;

    // 3. Emit compiled Tier-2 GDSII cell structures (.msgds)
    const compactHardMacros = opts.compactHardMacros ?? true;
    const gdsStructuresToEmit: GdsiiStructure[] = [];
    const emittedGdsNames = new Set<string>();

    for (const macroName of Object.keys(fpCells).sort()) {
      const macroDetail = macroDetailsByName.get(macroName);
      const rawStruct = structByName.get(macroName);
      const isHardMacro = Boolean(hardMacros[macroName]);
      if (isHardMacro && compactHardMacros && macroDetail) {
        const hasSubRefs = rawStruct?.elements.some((el) => el.kind === "sref" || el.kind === "aref") ?? false;
        if (hasSubRefs || !rawStruct) {
          gdsStructuresToEmit.push(buildCompactHardMacroGds(macroDetail, rawStruct, dbUnitToUm));
          emittedGdsNames.add(macroName);
          continue;
        }
      }
      if (rawStruct) {
        gdsStructuresToEmit.push(rawStruct);
        emittedGdsNames.add(macroName);
      }
    }
    if (gdsStructuresToEmit.length === 0) {
      for (const s of structByName.values()) {
        if (includeCell(s.name) && !emittedGdsNames.has(s.name)) {
          gdsStructuresToEmit.push(s);
          emittedGdsNames.add(s.name);
        }
      }
    }

    const msgdsCompiled = encodeMsgdsArchive(gdsStructuresToEmit, dbUnitToUm * 1e-6);
    const msgdsFile = `${tr.id}.msgds`;
    fs.writeFileSync(path.join(outDir, msgdsFile), msgdsCompiled.bytes);
    memMsgds[tr.id] = msgdsCompiled.bytes;
    totalRemoteBytes += msgdsCompiled.bytes.byteLength;

    // 4. Compile Tier-2 Liberty timing corners (.mslib), grouping multi-macro `.lib` files by corner
    const macroNameSet = new Set(Object.keys(fpCells));
    const groupedByCorner = new Map<string, LibertyLibrary>();
    for (const libPath of libFiles) {
      const rawBase = path.basename(libPath, ".lib");
      const cornerId = normalizeCornerId(tr.id, rawBase, macroNameSet);
      const liberty = parseLibertyClean(fs.readFileSync(libPath, "utf-8") as string, includeCell);
      if (Object.keys(liberty.cells).length === 0) continue;
      const existing = groupedByCorner.get(cornerId);
      if (!existing) {
        groupedByCorner.set(cornerId, liberty);
      } else {
        Object.assign(existing.cells, liberty.cells);
      }
    }

    const compiledCorners: PdkCornerManifest[] = [];
    for (const [cornerId, liberty] of groupedByCorner) {
      const procLower = cornerId.toLowerCase();
      const processCorner: PdkCornerManifest["process"] = procLower.includes("ss")
        ? "ss"
        : procLower.includes("ff")
          ? "ff"
          : "tt";
      const mslibCompiled = encodeMslibArchive(liberty);
      const mslibFile = `${tr.id}__${cornerId}.mslib`;
      fs.writeFileSync(path.join(outDir, mslibFile), mslibCompiled.bytes);
      memMslib[`${tr.id}:${cornerId}`] = mslibCompiled.bytes;
      totalRemoteBytes += mslibCompiled.bytes.byteLength;
      compiledCorners.push({
        id: cornerId,
        process: processCorner,
        voltageV: liberty.nominalVoltageV,
        tempC: liberty.nominalTempC,
        mslibFile,
        totalBytes: mslibCompiled.bytes.byteLength,
        sha256: mslibCompiled.sha256,
        cellRanges: mslibCompiled.cellRanges,
      });
    }

    const stdCellMap = presetTrack.stdCellMap ?? SKY130A_STDCELL_MAP;
    const { physicalCells, multiDriveMap } = detectPhysicalCellsAndMultiDrive(fpCells, stdCellMap);
    const hasHardMacros = Object.keys(hardMacros).length > 0;
    const resolvedMacroKind: PdkTrackManifest["macroKind"] =
      opts.macroKind ??
      presetTrack.macroKind ??
      (hasHardMacros && Object.keys(hardMacros).length === Object.keys(fpCells).length ? "sram" : "stdcell");

    compiledTracks.push({
      id: tr.id,
      label: presetTrack.label,
      macroKind: resolvedMacroKind,
      siteWidthDb,
      rowHeightDb,
      dbUnitToUm,
      mslefFile,
      mslefBytes: mslefBytes.byteLength,
      mslefSha256,
      msgdsFile,
      msgdsBytes: msgdsCompiled.bytes.byteLength,
      msgdsSha256: msgdsCompiled.sha256,
      cellGdsRanges: msgdsCompiled.cellRanges,
      stdCellMap,
      ...(physicalCells ? { physicalCells } : {}),
      ...(multiDriveMap ? { multiDriveMap } : {}),
      ...(hasHardMacros ? { hardMacros } : {}),
      corners: compiledCorners,
    });
  }

  const mirrors: PdkManifest["mirrors"] = [];
  if (opts.s3Url) mirrors.push({ kind: "s3", baseUrl: opts.s3Url, priority: 1 });
  if (opts.githubUrl) mirrors.push({ kind: "github-release", baseUrl: opts.githubUrl, priority: 2 });
  if (mirrors.length === 0) mirrors.push(...basePreset.mirrors);

  const manifest: PdkManifest = {
    schemaVersion: 1,
    id: opts.pdkId,
    name: basePreset.name,
    foundry: basePreset.foundry,
    nodeNm: basePreset.nodeNm,
    license: basePreset.license,
    version: opts.version ?? basePreset.version,
    mirrors,
    layers: basePreset.layers,
    tracks: compiledTracks,
    totalRemoteBytes,
  };

  fs.writeFileSync(path.join(outDir, "pdk-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  if (opts.singleFile) {
    const containerBlobs: Record<string, Uint8Array> = {};
    for (const track of compiledTracks) {
      if (memMslef[track.id]) containerBlobs[track.mslefFile] = memMslef[track.id]!;
      if (memMsgds[track.id]) containerBlobs[track.msgdsFile] = memMsgds[track.id]!;
      for (const corner of track.corners) {
        const key = `${track.id}:${corner.id}`;
        if (memMslib[key]) containerBlobs[corner.mslibFile] = memMslib[key]!;
      }
    }
    const mspdkBytes = encodeMspdkContainer(manifest, containerBlobs);
    fs.writeFileSync(path.join(outDir, `${manifest.id}.mspdk`), mspdkBytes);
  }

  if (opts.selfCheck) {
    const provider = new MemoryPdkProvider({
      manifest,
      mslefByTrack: memMslef,
      mslibByTrackCorner: memMslib,
      msgdsByTrack: memMsgds,
    });
    const primaryTrack = manifest.tracks[0];
    if (primaryTrack?.macroKind === "sram") {
      const fp = await provider.getFootprints(primaryTrack.id);
      const macroNames = Object.keys(fp.cells);
      if (macroNames.length === 0) {
        throw new Error("PDK compiler self-check failed: SRAM track contains 0 macro footprints.");
      }
      const gdsMap = await provider.getCellGdsMacros(primaryTrack.id, macroNames);
      if (Object.keys(gdsMap).length !== macroNames.length) {
        throw new Error("PDK compiler self-check failed: missing GDS macro structure.");
      }
    } else {
      const refVerilog =
        "module ref_alu(input clk, input rst, input a, input b, output reg y); always @(posedge clk) if (rst) y <= 0; else y <= a ^ b; endmodule\n";
      const checkRes = await runRtlToGdsiiTapeoutWithPdk(refVerilog, provider, { verifyLec: true });
      if (checkRes.tapeout.lec?.equivalent === false) {
        throw new Error("PDK compiler self-check failed SAT LEC equivalence.");
      }
    }
  }

  return manifest;
}
