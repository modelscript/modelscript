// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/modflow/wasm-parser";
import { cstLineText, groupAllCstTokensByLine } from "@modelscript/runtime";
import type { ChdData, DiscretizationData, ModflowModel, NpfData, RiverData, SourceSpan, WellData } from "../types.js";

export type ModflowPackageKind = "DIS" | "NPF" | "IC" | "WEL" | "RIV" | "CHD";

export interface ModflowPackageInputs {
  dis?: string | undefined;
  npf?: string | undefined;
  ic?: string | undefined;
  wel?: string | undefined;
  riv?: string | undefined;
  chd?: string | undefined;
}

function getModflowWasmParser() {
  return getOrLoadLanguageWasmParser("modflow", import.meta.url, createWasmParserSync);
}

/**
 * Parses numeric tokens including Fortran double-precision exponents (e.g., `1D1` -> `10`).
 */
export function parseModflowNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const normalized = trimmed.replace(/[dD](?=[+-]?\d)/, "e");
  return Number(normalized);
}

interface ActiveGridField {
  name: string;
  layered: boolean;
  factor: number;
  readingInternal: boolean;
  values: number[];
  layerIdx: number;
}

interface ParserState {
  nlay: number;
  nrow: number;
  ncol: number;
  delr: number[];
  delc: number[];
  top: number;
  botm: number[];
  k: number;
  k33: number;
  ss: number;
  sy: number;
  icelltype: number | undefined;
  kLayers: number[];
  k33Layers: number[];
  icelltypeLayers: number[];
  wells: WellData[];
  rivers: RiverData[];
  chds: ChdData[];
  initialHeads: number[][][] | undefined;
  disFieldSpans: Record<string, SourceSpan>;
  npfFieldSpans: Record<string, SourceSpan>;
}

function makeLineSpan(rawLines: string[], rowZero: number): SourceSpan {
  const raw = rawLines[rowZero] ?? "";
  const code = raw.replace(/(#|!|\/\/).*$/, "");
  const trimmedEnd = code.trimEnd().length;
  const firstNonWs = code.search(/\S/);
  const startChar = firstNonWs >= 0 ? firstNonWs : 0;
  const endChar = Math.max(startChar + 1, trimmedEnd);
  return {
    line: rowZero + 1,
    col: startChar + 1,
    endLine: rowZero + 1,
    endCol: endChar + 1,
  };
}

function createInitialState(): ParserState {
  return {
    nlay: 1,
    nrow: 1,
    ncol: 1,
    delr: [100.0],
    delc: [100.0],
    top: 100.0,
    botm: [0.0],
    k: 10.0,
    k33: 1.0,
    ss: 1.0e-5,
    sy: 0.15,
    icelltype: undefined,
    kLayers: [],
    k33Layers: [],
    icelltypeLayers: [],
    wells: [],
    rivers: [],
    chds: [],
    initialHeads: undefined,
    disFieldSpans: {},
    npfFieldSpans: {},
  };
}

const GRIDDATA_KEYWORDS = new Set([
  "DELR",
  "DELC",
  "TOP",
  "BOTM",
  "ICELLTYPE",
  "K",
  "K22",
  "K33",
  "SS",
  "SY",
  "STRT",
  "IDOMAIN",
  "WETDRY",
  "ANGLE1",
  "ANGLE2",
  "ANGLE3",
]);

function detectPackageKind(token: string): ModflowPackageKind | null {
  const upper = token.toUpperCase();
  if (upper.startsWith("DIS")) return "DIS";
  if (upper.startsWith("NPF")) return "NPF";
  if (upper === "IC" || upper === "IC6" || upper === "IC8") return "IC";
  if (upper.startsWith("WEL")) return "WEL";
  if (upper.startsWith("RIV")) return "RIV";
  if (upper.startsWith("CHD")) return "CHD";
  return null;
}

function ensureInitialHeads(state: ParserState): number[][][] {
  if (!state.initialHeads) {
    state.initialHeads = Array.from({ length: state.nlay }, () =>
      Array.from({ length: state.nrow }, () => Array.from({ length: state.ncol }, () => state.top)),
    );
  }
  while (state.initialHeads.length < state.nlay) {
    state.initialHeads.push(
      Array.from({ length: state.nrow }, () => Array.from({ length: state.ncol }, () => state.top)),
    );
  }
  return state.initialHeads;
}

function applyLayerValues(state: ParserState, field: ActiveGridField, values: number[]): void {
  if (values.length === 0) return;
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  switch (field.name) {
    case "DELR":
      state.delr = values;
      break;
    case "DELC":
      state.delc = values;
      break;
    case "TOP":
      state.top = mean;
      break;
    case "BOTM":
      if (field.layerIdx === 0) state.botm = [];
      state.botm.push(mean);
      field.layerIdx++;
      break;
    case "K":
      if (field.layerIdx === 0) state.kLayers = [];
      state.kLayers.push(mean);
      state.k = state.kLayers[0]!;
      field.layerIdx++;
      break;
    case "K33":
      if (field.layerIdx === 0) state.k33Layers = [];
      state.k33Layers.push(mean);
      state.k33 = state.k33Layers[0]!;
      field.layerIdx++;
      break;
    case "ICELLTYPE": {
      const itype = Math.trunc(values[0]!);
      if (field.layerIdx === 0) state.icelltypeLayers = [];
      state.icelltypeLayers.push(itype);
      state.icelltype = state.icelltypeLayers[0]!;
      field.layerIdx++;
      break;
    }
    case "SS":
      state.ss = mean;
      break;
    case "SY":
      state.sy = mean;
      break;
    case "STRT": {
      const heads = ensureInitialHeads(state);
      const layer = Math.min(field.layerIdx, state.nlay - 1);
      for (let r = 0; r < state.nrow; r++) {
        for (let c = 0; c < state.ncol; c++) {
          const idx = r * state.ncol + c;
          heads[layer]![r]![c] = values[idx] ?? values[values.length - 1]!;
        }
      }
      field.layerIdx++;
      break;
    }
  }
}

function expectedArrayCount(state: ParserState, fieldName: string): number {
  if (fieldName === "DELR") return Math.max(1, state.ncol);
  if (fieldName === "DELC") return Math.max(1, state.nrow);
  return Math.max(1, state.nrow * state.ncol);
}

function parseModflowIntoState(content: string, state: ParserState, packageHint?: ModflowPackageKind): void {
  const cstTree = getModflowWasmParser().parse(content);
  const cstLines = groupAllCstTokensByLine(cstTree?.rootNode);
  const rawLines = content.split(/\r?\n/);

  let activePackage: ModflowPackageKind | null = packageHint ?? null;
  let currentBlock: string | null = null;
  let activeGridField: ActiveGridField | null = null;
  let currentSpan: SourceSpan = makeLineSpan(rawLines, 0);

  function flushGridField() {
    if (activeGridField && activeGridField.readingInternal && activeGridField.values.length > 0) {
      applyLayerValues(state, activeGridField, activeGridField.values);
    }
    activeGridField = null;
  }

  for (const { row: i, tokens: cstTokens } of cstLines) {
    const rawLine = cstLineText(content, cstTokens);
    const lineWithoutComment = rawLine.replace(/(#|!|\/\/).*$/, "").trim();
    if (!lineWithoutComment) continue;

    currentSpan = makeLineSpan(rawLines, i);
    const tokens = lineWithoutComment.split(/[\s,]+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const upper0 = tokens[0]!.toUpperCase();

    if (upper0 === "BEGIN") {
      flushGridField();
      const rawBlock = tokens[1]?.toUpperCase() ?? "UNKNOWN";
      if (rawBlock === "PACKAGE" && tokens[2]) {
        const pkg = detectPackageKind(tokens[2]);
        if (pkg) activePackage = pkg;
        currentBlock = tokens[2].toUpperCase();
      } else {
        const pkg = detectPackageKind(rawBlock);
        if (pkg) activePackage = pkg;
        currentBlock = rawBlock;
      }
      continue;
    } else if (upper0 === "END") {
      flushGridField();
      currentBlock = null;
      continue;
    }

    const block = currentBlock ?? "";

    if (block === "OPTIONS") {
      continue;
    }

    if (block === "DIMENSIONS") {
      handleDisLine(tokens);
      continue;
    }

    if (block === "GRIDDATA") {
      handleGridDataLine(tokens);
      continue;
    }

    if (block === "PERIOD") {
      if (activePackage === "WEL") {
        handleWelLine(tokens, i + 1);
      } else if (activePackage === "RIV") {
        handleRivLine(tokens, i + 1);
      } else if (activePackage === "CHD") {
        handleChdLine(tokens, i + 1);
      }
      continue;
    }

    if (block.includes("DIS") || upper0 === "DIS" || upper0 === "DIS6") {
      handleDisLine(tokens);
    } else if (block.includes("NPF") || upper0 === "NPF" || upper0 === "NPF6") {
      handleNpfLine(tokens);
    } else if (block.includes("IC")) {
      handleGridDataLine(tokens);
    } else if (block.includes("WEL") || upper0 === "WEL" || upper0 === "WELL") {
      handleWelLine(tokens, i + 1);
    } else if (block.includes("RIV") || upper0 === "RIV" || upper0 === "RIVER") {
      handleRivLine(tokens, i + 1);
    } else if (block.includes("CHD") || upper0 === "CHD") {
      handleChdLine(tokens, i + 1);
    } else {
      handleGlobalFreeFormat(tokens);
    }
  }

  flushGridField();

  function handleGridDataLine(tokens: string[]) {
    const upper0 = tokens[0]!.toUpperCase();
    if (GRIDDATA_KEYWORDS.has(upper0)) {
      flushGridField();
      const hasLayered = tokens.slice(1).some((t) => t.toUpperCase() === "LAYERED");
      const nonKeyword = tokens.slice(1).filter((t) => t.toUpperCase() !== "LAYERED");

      if (nonKeyword.length > 0 && !hasLayered) {
        if (handleInlineGridKeyword(upper0, nonKeyword)) {
          return;
        }
      }

      activeGridField = {
        name: upper0,
        layered: hasLayered,
        factor: 1.0,
        readingInternal: false,
        values: [],
        layerIdx: 0,
      };
      return;
    }

    if (!activeGridField) {
      // Fallback for inline statements without prior keyword
      handleDisLine(tokens);
      handleNpfLine(tokens);
      return;
    }

    if (upper0 === "CONSTANT" && tokens[1]) {
      const val = parseModflowNumber(tokens[1]);
      if (!Number.isNaN(val)) {
        if (activeGridField.name === "DELR") {
          state.delr = [val];
        } else if (activeGridField.name === "DELC") {
          state.delc = [val];
        } else if (activeGridField.name === "TOP") {
          state.top = val;
          state.disFieldSpans["top"] = currentSpan;
        } else if (activeGridField.name === "BOTM") {
          if (activeGridField.layerIdx === 0) state.botm = [];
          state.botm.push(val);
          state.disFieldSpans[`botm:${activeGridField.layerIdx + 1}`] = currentSpan;
          state.disFieldSpans["botm"] = currentSpan;
          activeGridField.layerIdx++;
        } else if (activeGridField.name === "K") {
          if (activeGridField.layerIdx === 0) state.kLayers = [];
          state.kLayers.push(val);
          state.k = state.kLayers[0]!;
          if (activeGridField.layerIdx === 0) state.npfFieldSpans["k"] = currentSpan;
          activeGridField.layerIdx++;
        } else if (activeGridField.name === "K33") {
          if (activeGridField.layerIdx === 0) state.k33Layers = [];
          state.k33Layers.push(val);
          state.k33 = state.k33Layers[0]!;
          if (activeGridField.layerIdx === 0) state.npfFieldSpans["k33"] = currentSpan;
          activeGridField.layerIdx++;
        } else if (activeGridField.name === "ICELLTYPE") {
          const itype = Math.trunc(val);
          if (activeGridField.layerIdx === 0) state.icelltypeLayers = [];
          state.icelltypeLayers.push(itype);
          state.icelltype = state.icelltypeLayers[0]!;
          activeGridField.layerIdx++;
        } else if (activeGridField.name === "SS") {
          state.ss = val;
          state.npfFieldSpans["ss"] = currentSpan;
        } else if (activeGridField.name === "SY") {
          state.sy = val;
          state.npfFieldSpans["sy"] = currentSpan;
        } else if (activeGridField.name === "STRT") {
          const heads = ensureInitialHeads(state);
          if (activeGridField.layered) {
            const layer = Math.min(activeGridField.layerIdx, state.nlay - 1);
            for (let r = 0; r < state.nrow; r++) {
              for (let c = 0; c < state.ncol; c++) {
                heads[layer]![r]![c] = val;
              }
            }
            activeGridField.layerIdx++;
          } else {
            for (let l = 0; l < state.nlay; l++) {
              for (let r = 0; r < state.nrow; r++) {
                for (let c = 0; c < state.ncol; c++) {
                  heads[l]![r]![c] = val;
                }
              }
            }
          }
        }
      }
      return;
    }

    if (upper0 === "INTERNAL") {
      let factor = 1.0;
      for (let idx = 1; idx < tokens.length - 1; idx++) {
        if (tokens[idx]!.toUpperCase() === "FACTOR") {
          const f = parseModflowNumber(tokens[idx + 1]!);
          if (!Number.isNaN(f)) factor = f;
        }
      }
      activeGridField.factor = factor;
      activeGridField.readingInternal = true;
      activeGridField.values = [];
      return;
    }

    if (upper0 === "OPEN/CLOSE") {
      return;
    }

    if (activeGridField.readingInternal) {
      const nums = tokens.map(parseModflowNumber).filter((n) => !Number.isNaN(n));
      for (const n of nums) {
        activeGridField.values.push(n * activeGridField.factor);
      }
      const need = expectedArrayCount(state, activeGridField.name);
      if (activeGridField.values.length >= need) {
        applyLayerValues(state, activeGridField, activeGridField.values.slice(0, need));
        activeGridField.values = activeGridField.values.slice(need);
        activeGridField.readingInternal = false;
      }
    }
  }

  function handleInlineGridKeyword(key: string, args: string[]): boolean {
    if (key === "DELR") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) state.delr = [val];
      return !Number.isNaN(val);
    }
    if (key === "DELC") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) state.delc = [val];
      return !Number.isNaN(val);
    }
    if (key === "TOP") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) {
        state.top = val;
        state.disFieldSpans["top"] = currentSpan;
      }
      return !Number.isNaN(val);
    }
    if (key === "BOTM") {
      if (args[0]!.toUpperCase() === "CONSTANT" && args[1]) {
        const val = parseModflowNumber(args[1]);
        if (!Number.isNaN(val)) {
          state.botm = [val];
          state.disFieldSpans["botm"] = currentSpan;
          state.disFieldSpans["botm:1"] = currentSpan;
          return true;
        }
      } else {
        const nums = args.map(parseModflowNumber).filter((n) => !Number.isNaN(n));
        if (nums.length > 0) {
          state.botm = nums;
          state.disFieldSpans["botm"] = currentSpan;
          for (let li = 1; li <= nums.length; li++) {
            state.disFieldSpans[`botm:${li}`] = currentSpan;
          }
          return true;
        }
      }
    }
    if (key === "K") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) {
        state.k = val;
        state.npfFieldSpans["k"] = currentSpan;
      }
      return !Number.isNaN(val);
    }
    if (key === "K33") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) {
        state.k33 = val;
        state.npfFieldSpans["k33"] = currentSpan;
      }
      return !Number.isNaN(val);
    }
    if (key === "SS") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) {
        state.ss = val;
        state.npfFieldSpans["ss"] = currentSpan;
      }
      return !Number.isNaN(val);
    }
    if (key === "SY") {
      const val = parseModflowNumber(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "");
      if (!Number.isNaN(val)) {
        state.sy = val;
        state.npfFieldSpans["sy"] = currentSpan;
      }
      return !Number.isNaN(val);
    }
    if (key === "ICELLTYPE") {
      const val = parseInt(args[args[0]!.toUpperCase() === "CONSTANT" ? 1 : 0] ?? "", 10);
      if (!Number.isNaN(val)) state.icelltype = val;
      return !Number.isNaN(val);
    }
    return false;
  }

  function handleGlobalFreeFormat(tokens: string[]) {
    const upper0 = tokens[0]!.toUpperCase();
    if (upper0 === "NLAY" && tokens[1]) {
      state.nlay = parseInt(tokens[1], 10);
    } else if (upper0 === "NROW" && tokens[1]) {
      state.nrow = parseInt(tokens[1], 10);
    } else if (upper0 === "NCOL" && tokens[1]) {
      state.ncol = parseInt(tokens[1], 10);
    } else if (GRIDDATA_KEYWORDS.has(upper0) && tokens.length > 1) {
      handleInlineGridKeyword(upper0, tokens.slice(1));
    }
  }

  function handleDisLine(tokens: string[]) {
    const key = tokens[0]!.toUpperCase();
    if (key === "NLAY" && tokens[1]) {
      state.nlay = parseInt(tokens[1], 10);
    } else if (key === "NROW" && tokens[1]) {
      state.nrow = parseInt(tokens[1], 10);
    } else if (key === "NCOL" && tokens[1]) {
      state.ncol = parseInt(tokens[1], 10);
    } else if (key === "DELR" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) state.delr = [val];
    } else if (key === "DELC" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) state.delc = [val];
    } else if (key === "TOP" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) {
        state.top = val;
        state.disFieldSpans["top"] = currentSpan;
      }
    } else if (key === "BOTM") {
      const nums = tokens
        .slice(1)
        .map(parseModflowNumber)
        .filter((n) => !Number.isNaN(n));
      if (nums.length > 0) {
        state.botm = nums;
        state.disFieldSpans["botm"] = currentSpan;
        for (let li = 1; li <= nums.length; li++) {
          state.disFieldSpans[`botm:${li}`] = currentSpan;
        }
      }
    }
  }

  function handleNpfLine(tokens: string[]) {
    const key = tokens[0]!.toUpperCase();
    if (key === "K" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) {
        state.k = val;
        state.npfFieldSpans["k"] = currentSpan;
      }
    } else if (key === "K33" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) {
        state.k33 = val;
        state.npfFieldSpans["k33"] = currentSpan;
      }
    } else if (key === "SS" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) {
        state.ss = val;
        state.npfFieldSpans["ss"] = currentSpan;
      }
    } else if (key === "SY" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseModflowNumber(tokens[idx] ?? "");
      if (!Number.isNaN(val)) {
        state.sy = val;
        state.npfFieldSpans["sy"] = currentSpan;
      }
    } else if (key === "ICELLTYPE" && tokens[1]) {
      const idx = tokens[1].toUpperCase() === "CONSTANT" ? 2 : 1;
      const val = parseInt(tokens[idx] ?? "", 10);
      if (!Number.isNaN(val)) state.icelltype = val;
    }
  }

  function handleWelLine(tokens: string[], lineNum: number) {
    let offset = 0;
    if (tokens[0]!.toUpperCase() === "WELL" || tokens[0]!.toUpperCase() === "WEL") {
      offset = 1;
    }
    if (tokens.length >= offset + 4) {
      const l = parseInt(tokens[offset]!, 10);
      const r = parseInt(tokens[offset + 1]!, 10);
      const c = parseInt(tokens[offset + 2]!, 10);
      const q = parseModflowNumber(tokens[offset + 3]!);
      const name = tokens[offset + 4] ?? undefined;
      if (!Number.isNaN(l) && !Number.isNaN(r) && !Number.isNaN(c) && !Number.isNaN(q)) {
        state.wells.push({
          cell: { layer: l, row: r, col: c },
          q,
          name,
          line: lineNum,
          span: currentSpan,
        });
      }
    }
  }

  function handleRivLine(tokens: string[], lineNum: number) {
    let offset = 0;
    if (tokens[0]!.toUpperCase() === "RIV" || tokens[0]!.toUpperCase() === "RIVER") {
      offset = 1;
    }
    if (tokens.length >= offset + 6) {
      const l = parseInt(tokens[offset]!, 10);
      const r = parseInt(tokens[offset + 1]!, 10);
      const c = parseInt(tokens[offset + 2]!, 10);
      const stage = parseModflowNumber(tokens[offset + 3]!);
      const cond = parseModflowNumber(tokens[offset + 4]!);
      const rbot = parseModflowNumber(tokens[offset + 5]!);
      if (
        !Number.isNaN(l) &&
        !Number.isNaN(r) &&
        !Number.isNaN(c) &&
        !Number.isNaN(stage) &&
        !Number.isNaN(cond) &&
        !Number.isNaN(rbot)
      ) {
        state.rivers.push({
          cell: { layer: l, row: r, col: c },
          stage,
          cond,
          rbot,
          line: lineNum,
          span: currentSpan,
        });
      }
    }
  }

  function handleChdLine(tokens: string[], lineNum: number) {
    let offset = 0;
    if (tokens[0]!.toUpperCase() === "CHD") {
      offset = 1;
    }
    if (tokens.length >= offset + 4) {
      const l = parseInt(tokens[offset]!, 10);
      const r = parseInt(tokens[offset + 1]!, 10);
      const c = parseInt(tokens[offset + 2]!, 10);
      const head = parseModflowNumber(tokens[offset + 3]!);
      if (!Number.isNaN(l) && !Number.isNaN(r) && !Number.isNaN(c) && !Number.isNaN(head)) {
        state.chds.push({
          cell: { layer: l, row: r, col: c },
          head,
          line: lineNum,
          span: currentSpan,
        });
      }
    }
  }
}

function finalizeState(state: ParserState, modelName: string): ModflowModel {
  if (state.botm.length < state.nlay) {
    const layerThickness = (state.top - (state.botm[state.botm.length - 1] ?? state.top)) / state.nlay || 10.0;
    while (state.botm.length < state.nlay) {
      const prev = state.botm[state.botm.length - 1] ?? state.top;
      state.botm.push(prev - layerThickness);
    }
  }

  const dis: DiscretizationData = {
    nlay: state.nlay,
    nrow: state.nrow,
    ncol: state.ncol,
    delr: state.delr,
    delc: state.delc,
    top: state.top,
    botm: state.botm,
    fieldSpans: state.disFieldSpans,
  };

  const npf: NpfData = {
    k: state.k,
    k33: state.k33,
    ss: state.ss,
    sy: state.sy,
    icelltype: state.icelltype,
    ...(state.kLayers.length > 0 ? { kLayers: state.kLayers } : {}),
    ...(state.k33Layers.length > 0 ? { k33Layers: state.k33Layers } : {}),
    ...(state.icelltypeLayers.length > 0 ? { icelltypeLayers: state.icelltypeLayers } : {}),
    fieldSpans: state.npfFieldSpans,
  };

  return {
    name: modelName,
    dis,
    npf,
    wells: state.wells,
    rivers: state.rivers,
    chds: state.chds,
    ...(state.initialHeads ? { initialHeads: state.initialHeads } : {}),
  };
}

/**
 * Parses a MODFLOW 6 or classic simulation file/deck.
 */
export function parseModflow(
  content: string,
  modelName = "MODFLOW_Aquifer",
  packageHint?: ModflowPackageKind,
): ModflowModel {
  const state = createInitialState();
  parseModflowIntoState(content, state, packageHint);
  return finalizeState(state, modelName);
}

/**
 * Parses separate official MODFLOW 6 package files (DIS, NPF, IC, WEL, RIV, CHD)
 * into a unified ModflowModel.
 */
export function parseModflowPackages(packages: ModflowPackageInputs, modelName = "MODFLOW_Aquifer"): ModflowModel {
  const state = createInitialState();
  if (packages.dis) parseModflowIntoState(packages.dis, state, "DIS");
  if (packages.npf) parseModflowIntoState(packages.npf, state, "NPF");
  if (packages.ic) parseModflowIntoState(packages.ic, state, "IC");
  if (packages.wel) parseModflowIntoState(packages.wel, state, "WEL");
  if (packages.riv) parseModflowIntoState(packages.riv, state, "RIV");
  if (packages.chd) parseModflowIntoState(packages.chd, state, "CHD");
  return finalizeState(state, modelName);
}
