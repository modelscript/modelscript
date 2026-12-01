// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Modelica -> KiCad Back-Annotation Engine.
 *
 * Parses Modelica parameter overrides (`R`, `C`, `L`, `widthMm`, `value`), formats
 * numeric SI values back into compact KiCad engineering strings, updates cloned
 * `.kicad_sch` schematics and `.kicad_pcb` boards, re-serializes both artifacts,
 * and reports schematic-to-PCB consistency and cross-domain TGG blast radius.
 */

import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { verifySchematicPcbConsistency } from "../consistency.js";
import { exportToKiCadPcb, exportToKiCadSchematic } from "../export.js";
import type {
  KiCadBoard,
  KiCadFootprint,
  KiCadLibSymbol,
  KiCadPad,
  KiCadSchematic,
  KiCadSymbolInstance,
} from "../types.js";
import { buildKiCadTggCorrespondences, computeKiCadBlastRadius, type KiCadBlastRadiusReport } from "./kicad-tgg.js";

export interface ModelicaParamUpdate {
  component: string;
  parameter: "R" | "C" | "L" | "widthMm" | "value";
  value: number | string;
}

export interface KiCadBackAnnotationResult {
  updatedSchematic?: KiCadSchematic;
  updatedSchematicSource?: string;
  updatedBoard?: KiCadBoard;
  updatedBoardSource?: string;
  appliedUpdates: Array<{ refDes: string; field: string; from: string; to: string }>;
  skippedUpdates: Array<{ component: string; reason: string }>;
  consistencyDiagnosticsCount: number;
  blastRadius?: KiCadBlastRadiusReport;
}

function formatCompactNumber(n: number): string {
  const rounded = Number(n.toPrecision(9));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * Formats a numeric SI quantity (`Ohm`, `F`, `H`) into a compact KiCad engineering string.
 */
export function formatSiToKiCadValue(value: number, kind: "R" | "C" | "L"): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);

  if (kind === "R") {
    if (abs === 0) return "0";
    if (abs >= 1e6) return `${formatCompactNumber(value / 1e6)}M`;
    if (abs >= 1e3) return `${formatCompactNumber(value / 1e3)}k`;
    if (abs < 1) return `${formatCompactNumber(value * 1e3)}m`;
    return formatCompactNumber(value);
  }

  if (kind === "C") {
    if (abs < 0.999e-9) return `${formatCompactNumber(value * 1e12)}pF`;
    if (abs < 0.999e-6) return `${formatCompactNumber(value * 1e9)}nF`;
    if (abs < 0.999e-3) return `${formatCompactNumber(value * 1e6)}uF`;
    return `${formatCompactNumber(value * 1e3)}mF`;
  }

  // kind === "L"
  if (abs < 0.999e-6) return `${formatCompactNumber(value * 1e9)}nH`;
  if (abs < 0.999e-3) return `${formatCompactNumber(value * 1e6)}uH`;
  if (abs < 0.999) return `${formatCompactNumber(value * 1e3)}mH`;
  return `${formatCompactNumber(value)}H`;
}

function stripModelicaComments(source: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" || source[i] === "\r" ? source[i]! : " ";
        i++;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function parseOverrideValue(raw: string): number | string {
  const trimmed = raw.trim().replace(/;+$/, "");
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function splitTopLevelCommas(text: string): Array<{ text: string; offset: number }> {
  const parts: Array<{ text: string; offset: number }> = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "(" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "]") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      parts.push({ text: text.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), offset: start });
  return parts;
}

function findMatchingParen(source: string, openIdx: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < source.length) {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extracts component/net parameter overrides (`R`, `C`, `L`, `widthMm`, `value`)
 * from Modelica source text (both component modifier syntax `R1(R=4700)` and
 * prefixed declarations/assignments `board_R1_R = 4700;`, `board.C1.C = 2.2e-7;`).
 */
export function parseModelicaParameterOverrides(modelicaSource: string): ModelicaParamUpdate[] {
  const cleaned = stripModelicaComments(modelicaSource);
  const matches: Array<{ offset: number; update: ModelicaParamUpdate }> = [];

  // 1. Component modifier style: R1(R=4700), C1(C=2.2e-7, T_ref=300), L1(value="4.7uH")
  const compHeadRe = /\b(R\w+|C\w+|L\w+)\s*\(/g;
  let compMatch: RegExpExecArray | null;
  while ((compMatch = compHeadRe.exec(cleaned)) !== null) {
    const component = compMatch[1]!;
    const openIdx = compMatch.index + compMatch[0].length - 1;
    const closeIdx = findMatchingParen(cleaned, openIdx);
    if (closeIdx < 0) continue;

    const body = cleaned.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelCommas(body);
    for (const arg of args) {
      const kvMatch = /^\s*(R|C|L|value)\s*=\s*("(?:[^"\\]|\\.)*"|[^),\s]+)/.exec(arg.text);
      if (!kvMatch) continue;
      const parameter = kvMatch[1] as "R" | "C" | "L" | "value";
      const rawVal = kvMatch[2]!;
      matches.push({
        offset: openIdx + 1 + arg.offset,
        update: {
          component,
          parameter,
          value: parseOverrideValue(rawVal),
        },
      });
    }
  }

  // 2. Prefixed declaration/assignment style: board_R1_R = 4700; / board.C1.C = 2.2e-7; / net_VCC_widthMm = 0.6;
  const assignRe =
    /(?:[Bb]oard_|[Bb]oard\.)?([A-Za-z0-9_]+)(?:_|\.)(R|C|L|widthMm|value)\s*=\s*("(?:[^"\\]|\\.)*"|[^;\s)]+)/g;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = assignRe.exec(cleaned)) !== null) {
    const component = assignMatch[1]!;
    const parameter = assignMatch[2] as ModelicaParamUpdate["parameter"];
    const rawVal = assignMatch[3]!;
    matches.push({
      offset: assignMatch.index,
      update: {
        component,
        parameter,
        value: parseOverrideValue(rawVal),
      },
    });
  }

  matches.sort((a, b) => a.offset - b.offset);
  return matches.map((m) => m.update);
}

function normalizeNetName(name: string): string {
  const stripped = name.replace(/^\/+/, "").trim();
  return stripped.replace(/^(Net-\(.+-)Pad([^)]+\))$/, "$1$2");
}

function cloneExtraProperties(target: object): Record<string, unknown> | undefined {
  const rec = target as Record<string, unknown>;
  const raw = rec["properties"];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return undefined;
}

function setValueWithProperty(target: { value: string }, nextValue: string): void {
  target.value = nextValue;
  const rec = target as unknown as Record<string, unknown>;
  const existing = rec["properties"];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    (existing as Record<string, unknown>)["Value"] = nextValue;
  } else {
    rec["properties"] = { Value: nextValue };
  }
}

function cloneSymbolInstance(sym: KiCadSymbolInstance): KiCadSymbolInstance {
  const extraProps = cloneExtraProperties(sym);
  const cloned: KiCadSymbolInstance = {
    ...sym,
    at: [sym.at[0], sym.at[1]],
    pins: sym.pins.map((p) => ({
      ...p,
      sheetPos: [p.sheetPos[0], p.sheetPos[1]],
    })),
    ...(sym.instances
      ? {
          instances: sym.instances.map((inst) => ({
            ...inst,
          })),
        }
      : {}),
    ...(sym.span ? { span: { ...sym.span } } : {}),
  };
  if (extraProps !== undefined) {
    (cloned as unknown as Record<string, unknown>)["properties"] = extraProps;
  }
  return cloned;
}

function cloneLibSymbol(libSym: KiCadLibSymbol): KiCadLibSymbol {
  return {
    ...libSym,
    pins: libSym.pins.map((p) => ({
      ...p,
      at: [p.at[0], p.at[1]],
    })),
  };
}

function cloneSchematic(sch: KiCadSchematic): KiCadSchematic {
  const libSymbols: Record<string, KiCadLibSymbol> = {};
  for (const [k, v] of Object.entries(sch.libSymbols)) {
    libSymbols[k] = cloneLibSymbol(v);
  }
  const cloned: KiCadSchematic = {
    ...sch,
    libSymbols,
    symbols: sch.symbols.map(cloneSymbolInstance),
    wires: sch.wires.map((w) => ({
      start: [w.start[0], w.start[1]],
      end: [w.end[0], w.end[1]],
    })),
    junctions: sch.junctions.map((j) => ({
      at: [j.at[0], j.at[1]],
    })),
    noConnects: sch.noConnects.map((nc) => ({
      at: [nc.at[0], nc.at[1]],
    })),
    labels: sch.labels.map((lbl) => ({
      ...lbl,
      at: [lbl.at[0], lbl.at[1]],
    })),
    ...(sch.buses
      ? {
          buses: sch.buses.map((b) => ({
            start: [b.start[0], b.start[1]],
            end: [b.end[0], b.end[1]],
          })),
        }
      : {}),
    ...(sch.busEntries
      ? {
          busEntries: sch.busEntries.map((be) => ({
            at: [be.at[0], be.at[1]],
            size: [be.size[0], be.size[1]],
          })),
        }
      : {}),
    ...(sch.busAliases
      ? {
          busAliases: sch.busAliases.map((ba) => ({
            name: ba.name,
            members: [...ba.members],
          })),
        }
      : {}),
    ...(sch.ercExclusions ? { ercExclusions: [...sch.ercExclusions] } : {}),
    diagnostics: sch.diagnostics.map((d) => ({
      ...d,
      ...(d.span ? { span: { ...d.span } } : {}),
    })),
  };

  const extraSheets = (sch as unknown as Record<string, unknown>)["sheets"];
  if (Array.isArray(extraSheets)) {
    (cloned as unknown as Record<string, unknown>)["sheets"] = extraSheets.map((s) =>
      s && typeof s === "object" ? { ...(s as Record<string, unknown>) } : s,
    );
  }

  return cloned;
}

function clonePad(pad: KiCadPad): KiCadPad {
  return {
    ...pad,
    at: [pad.at[0], pad.at[1]],
    boardPos: [pad.boardPos[0], pad.boardPos[1]],
    size: [pad.size[0], pad.size[1]],
    layers: [...pad.layers],
    ...(pad.drillSize ? { drillSize: [pad.drillSize[0], pad.drillSize[1]] } : {}),
  };
}

function cloneFootprint(fp: KiCadFootprint): KiCadFootprint {
  const extraProps = cloneExtraProperties(fp);
  const cloned: KiCadFootprint = {
    ...fp,
    at: [fp.at[0], fp.at[1]],
    pads: fp.pads.map(clonePad),
    ...(fp.bodySizeMm ? { bodySizeMm: [fp.bodySizeMm[0], fp.bodySizeMm[1]] } : {}),
    ...(fp.courtyardBbox
      ? { courtyardBbox: [fp.courtyardBbox[0], fp.courtyardBbox[1], fp.courtyardBbox[2], fp.courtyardBbox[3]] }
      : {}),
    ...(fp.fabPolygon ? { fabPolygon: fp.fabPolygon.map((pt) => [pt[0], pt[1]] as [number, number]) } : {}),
    ...(fp.models3d
      ? {
          models3d: fp.models3d.map((m) => ({
            ...m,
            offsetMm: [m.offsetMm[0], m.offsetMm[1], m.offsetMm[2]],
            scale: [m.scale[0], m.scale[1], m.scale[2]],
            rotateDeg: [m.rotateDeg[0], m.rotateDeg[1], m.rotateDeg[2]],
          })),
        }
      : {}),
    ...(fp.span ? { span: { ...fp.span } } : {}),
  };
  if (extraProps !== undefined) {
    (cloned as unknown as Record<string, unknown>)["properties"] = extraProps;
  }
  return cloned;
}

function cloneBoard(board: KiCadBoard): KiCadBoard {
  return {
    ...board,
    layers: board.layers.map((l) => ({ ...l })),
    stackup: board.stackup.map((s) => ({ ...s })),
    nets: board.nets.map((n) => ({ ...n, ...(n.span ? { span: { ...n.span } } : {}) })),
    footprints: board.footprints.map(cloneFootprint),
    segments: board.segments.map((s) => ({
      ...s,
      start: [s.start[0], s.start[1]],
      end: [s.end[0], s.end[1]],
      ...(s.span ? { span: { ...s.span } } : {}),
    })),
    arcs: board.arcs.map((a) => ({
      ...a,
      start: [a.start[0], a.start[1]],
      mid: [a.mid[0], a.mid[1]],
      end: [a.end[0], a.end[1]],
      ...(a.span ? { span: { ...a.span } } : {}),
    })),
    vias: board.vias.map((v) => ({
      ...v,
      at: [v.at[0], v.at[1]],
      layers: [...v.layers],
      ...(v.span ? { span: { ...v.span } } : {}),
    })),
    zones: board.zones.map((z) => ({
      ...z,
      vertices: z.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
      ...(z.filledPolygons
        ? {
            filledPolygons: z.filledPolygons.map((fp) => ({
              layer: fp.layer,
              vertices: fp.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
            })),
          }
        : {}),
      ...(z.span ? { span: { ...z.span } } : {}),
    })),
    ...(board.keepoutZones
      ? {
          keepoutZones: board.keepoutZones.map((kz) => ({
            ...kz,
            layers: [...kz.layers],
            vertices: kz.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
            ...(kz.span ? { span: { ...kz.span } } : {}),
          })),
        }
      : {}),
    outline: board.outline.map((pt) => [pt[0], pt[1]] as [number, number]),
    ...(board.outlineHoles
      ? {
          outlineHoles: board.outlineHoles.map((hole) => hole.map((pt) => [pt[0], pt[1]] as [number, number])),
        }
      : {}),
    ...(board.graphicLines
      ? {
          graphicLines: board.graphicLines.map((gl) => ({
            ...gl,
            start: [gl.start[0], gl.start[1]],
            end: [gl.end[0], gl.end[1]],
          })),
        }
      : {}),
    ...(board.graphicPolys
      ? {
          graphicPolys: board.graphicPolys.map((gp) => ({
            ...gp,
            vertices: gp.vertices.map((pt) => [pt[0], pt[1]] as [number, number]),
          })),
        }
      : {}),
    ...(board.graphicTexts
      ? {
          graphicTexts: board.graphicTexts.map((gt) => ({
            ...gt,
            at: [gt.at[0], gt.at[1]],
          })),
        }
      : {}),
    diagnostics: board.diagnostics.map((d) => ({
      ...d,
      ...(d.span ? { span: { ...d.span } } : {}),
    })),
  };
}

/**
 * Back-annotates Modelica parameter overrides (`R`, `C`, `L`, `value`, `widthMm`)
 * into cloned KiCad schematic and PCB structures, re-serializes both documents,
 * and computes consistency diagnostics and cross-domain blast radius.
 */
export function backAnnotateModelicaToKiCad(input: {
  schematic?: KiCadSchematic;
  board?: KiCadBoard;
  updates: readonly ModelicaParamUpdate[];
  modelicaPrefix?: string;
}): KiCadBackAnnotationResult {
  const updatedSchematic = input.schematic ? cloneSchematic(input.schematic) : undefined;
  const updatedBoard = input.board ? cloneBoard(input.board) : undefined;

  const appliedUpdates: KiCadBackAnnotationResult["appliedUpdates"] = [];
  const skippedUpdates: KiCadBackAnnotationResult["skippedUpdates"] = [];

  const boardNetNameById = new Map<number, string>();
  if (updatedBoard) {
    for (const net of updatedBoard.nets) {
      if (net.name) boardNetNameById.set(net.id, net.name);
    }
  }

  for (const u of input.updates) {
    if (u.parameter === "widthMm") {
      if (!updatedBoard) {
        skippedUpdates.push({
          component: u.component,
          reason: "No board provided for widthMm update.",
        });
        continue;
      }

      const nextWidth = typeof u.value === "number" ? u.value : Number(u.value);
      if (!Number.isFinite(nextWidth) || nextWidth <= 0) {
        skippedUpdates.push({
          component: u.component,
          reason: `Invalid widthMm value '${String(u.value)}'.`,
        });
        continue;
      }

      const rawComp = u.component.trim();
      const strippedComp = rawComp.replace(/^net_/i, "");
      const targetNorms = new Set<string>();
      const normRaw = normalizeNetName(rawComp);
      const normStripped = normalizeNetName(strippedComp);
      if (normRaw) targetNorms.add(normRaw);
      if (normStripped) targetNorms.add(normStripped);

      let matchedSegments = 0;
      const recordedFromWidths = new Set<string>();
      for (const seg of updatedBoard.segments) {
        const segNet = seg.netName || boardNetNameById.get(seg.netId) || "";
        const normSegNet = normalizeNetName(segNet);
        if (!normSegNet || !targetNorms.has(normSegNet)) continue;

        const prevWidth = String(seg.width);
        seg.width = nextWidth;
        matchedSegments++;
        const recordKey = `${normSegNet}::${prevWidth}`;
        if (!recordedFromWidths.has(recordKey)) {
          recordedFromWidths.add(recordKey);
          appliedUpdates.push({
            refDes: normSegNet,
            field: "widthMm",
            from: prevWidth,
            to: String(nextWidth),
          });
        }
      }

      if (matchedSegments === 0) {
        skippedUpdates.push({
          component: u.component,
          reason: `No board segments matched net '${u.component}'.`,
        });
      }
      continue;
    }

    // Parameter is "R" | "C" | "L" | "value"
    const nextValue =
      (u.parameter === "R" || u.parameter === "C" || u.parameter === "L") && typeof u.value === "number"
        ? formatSiToKiCadValue(u.value, u.parameter)
        : String(u.value);

    let matchedAny = false;

    if (updatedSchematic) {
      const matchingSymbols = updatedSchematic.symbols.filter((sym) => sym.refDes === u.component);
      if (matchingSymbols.length > 0) {
        matchedAny = true;
        const seenFrom = new Set<string>();
        for (const sym of matchingSymbols) {
          const prevVal = sym.value;
          setValueWithProperty(sym, nextValue);
          if (!seenFrom.has(prevVal)) {
            seenFrom.add(prevVal);
            appliedUpdates.push({
              refDes: u.component,
              field: "schematic.value",
              from: prevVal,
              to: nextValue,
            });
          }
        }
      }
    }

    if (updatedBoard) {
      const matchingFootprints = updatedBoard.footprints.filter((fp) => fp.refDes === u.component);
      if (matchingFootprints.length > 0) {
        matchedAny = true;
        const seenFrom = new Set<string>();
        for (const fp of matchingFootprints) {
          const prevVal = fp.value;
          setValueWithProperty(fp, nextValue);
          if (!seenFrom.has(prevVal)) {
            seenFrom.add(prevVal);
            appliedUpdates.push({
              refDes: u.component,
              field: "pcb.value",
              from: prevVal,
              to: nextValue,
            });
          }
        }
      }
    }

    if (!matchedAny) {
      skippedUpdates.push({
        component: u.component,
        reason: `Component '${u.component}' not found in schematic or board.`,
      });
    }
  }

  const updatedSchematicSource = updatedSchematic ? exportToKiCadSchematic(updatedSchematic) : undefined;
  const updatedBoardSource = updatedBoard ? exportToKiCadPcb(kicadBoardToPcbLayout(updatedBoard)) : undefined;

  const consistencyDiagnosticsCount =
    updatedSchematic && updatedBoard ? verifySchematicPcbConsistency(updatedSchematic, updatedBoard).length : 0;

  let blastRadius: KiCadBlastRadiusReport | undefined;
  if (input.board && updatedBoard) {
    const thread = buildKiCadTggCorrespondences({
      ...(input.schematic !== undefined ? { schematic: input.schematic } : {}),
      board: input.board,
      ...(input.modelicaPrefix !== undefined ? { modelicaPrefix: input.modelicaPrefix } : {}),
    });
    blastRadius = computeKiCadBlastRadius(input.board, updatedBoard, thread);
  }

  return {
    ...(updatedSchematic !== undefined ? { updatedSchematic } : {}),
    ...(updatedSchematicSource !== undefined ? { updatedSchematicSource } : {}),
    ...(updatedBoard !== undefined ? { updatedBoard } : {}),
    ...(updatedBoardSource !== undefined ? { updatedBoardSource } : {}),
    appliedUpdates,
    skippedUpdates,
    consistencyDiagnosticsCount,
    ...(blastRadius !== undefined ? { blastRadius } : {}),
  };
}
