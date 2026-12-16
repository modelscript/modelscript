// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — Schlumberger INTERSECT (.ixf, .ixpy, .data) Parser.
 *
 * Parses ECLIPSE card-deck sections via @modelscript/eclipse, structured IXF blocks
 * (MODEL_DEFINITION, FIELD_MANAGEMENT, RESERVOIR_MODEL, SURFACE_NETWORK, WELL_CONSTRAINT,
 * FM_ACTION), and embedded/standalone IxPy Python field-management scripts.
 */

import { parseEclipse } from "@modelscript/eclipse/parser";
import type { EclipseDeck, EclipseWell } from "@modelscript/eclipse/types";
import type {
  IntersectDeck,
  IntersectRange,
  IxfBlock,
  IxPyAction,
  IxPyConstraint,
  IxPyConstraintType,
  IxPyScript,
} from "../types.js";

const IXF_BLOCK_KINDS = new Set([
  "MODEL_DEFINITION",
  "FIELD_MANAGEMENT",
  "RESERVOIR_MODEL",
  "SURFACE_NETWORK",
  "WELL_CONSTRAINT",
  "FM_ACTION",
  "WELL",
  "WELL_DEFINITION",
  "GROUP",
  "GROUP_DEFINITION",
]);

const ECLIPSE_MARKERS_RE =
  /^\s*(?:RUNSPEC|GRID|EDIT|PROPS|REGIONS|SOLUTION|SUMMARY|SCHEDULE|DIMENS|WELSPECS|COMPDAT|WCONPROD|WCONINJE)\b/im;
const IXF_MARKERS_RE =
  /\b(?:MODEL_DEFINITION|FIELD_MANAGEMENT|RESERVOIR_MODEL|SURFACE_NETWORK|WELL_CONSTRAINT|FM_ACTION|START_PYTHON|END_PYTHON)\b/i;
const PYTHON_IXPY_RE = /\b(?:get_well|get_group|set_constraint|FieldManagement|def\s+\w+\s*\()\b/;

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const val = lineStarts[mid] ?? 0;
    if (val <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineStarts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    column: Math.max(1, offset - lineStart + 1),
  };
}

function makeRange(lineStarts: number[], startOffset: number, endOffset: number): IntersectRange {
  const start = offsetToLineCol(lineStarts, startOffset);
  const end = offsetToLineCol(lineStarts, Math.max(startOffset, endOffset));
  return {
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
    startOffset,
    endOffset,
  };
}

function normalizeConstraintType(raw: string): IxPyConstraintType {
  const up = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "");
  if (up === "BHP" || up === "MIN_BHP" || up === "MAX_BHP" || up === "BHP_LIMIT") return "BHP";
  if (up === "THP" || up === "MIN_THP" || up === "MAX_THP") return "THP";
  if (up === "ORAT" || up === "OIL_RATE" || up === "MAX_OIL_RATE" || up === "OIL") return "ORAT";
  if (up === "WRAT" || up === "WATER_RATE" || up === "MAX_WATER_RATE" || up === "WATER") return "WRAT";
  if (up === "GRAT" || up === "GAS_RATE" || up === "MAX_GAS_RATE" || up === "GAS") return "GRAT";
  if (up === "LRAT" || up === "LIQUID_RATE" || up === "MAX_LIQUID_RATE" || up === "LIQUID") return "LRAT";
  if (up === "RATE" || up === "MAX_RATE" || up === "MIN_RATE") return "RATE";
  if (up === "WATER_CUT" || up === "WCUT" || up === "MAX_WATER_CUT") return "WATER_CUT";
  if (up === "GOR" || up === "MAX_GOR") return "GOR";
  return "CUSTOM";
}

interface PythonSpan {
  name: string;
  body: string;
  bodyStartOffset: number;
  startOffset: number;
  endOffset: number;
  range: IntersectRange;
}

function extractPythonSpans(
  source: string,
  lineStarts: number[],
): {
  spans: PythonSpan[];
  unclosed: IntersectRange[];
  maskedSource: string;
} {
  const lines = source.split("\n");
  const spans: PythonSpan[] = [];
  const unclosed: IntersectRange[] = [];
  const maskedChars = source.split("");

  let inPython = false;
  let pyStartOffset = 0;
  let pyBodyStartOffset = 0;
  let pyName = "";
  let blockCount = 0;
  let currentOffset = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const lineEndOffset = currentOffset + rawLine.length;
    const trimmed = rawLine.trim();
    const upper = trimmed.toUpperCase();

    if (!inPython && /^START_PYTHON\b/.test(upper)) {
      inPython = true;
      blockCount++;
      const nameMatch = /^START_PYTHON\s+["']?([A-Za-z0-9_.-]+)["']?/i.exec(trimmed);
      pyName = nameMatch?.[1] ?? `IxPyBlock_${blockCount}`;
      pyStartOffset = currentOffset;
      pyBodyStartOffset = Math.min(source.length, lineEndOffset + 1);
      for (let k = currentOffset; k < lineEndOffset && k < maskedChars.length; k++) {
        maskedChars[k] = " ";
      }
    } else if (inPython && /^END_PYTHON\b/.test(upper)) {
      const bodyEnd = Math.max(pyBodyStartOffset, currentOffset);
      const body = source.slice(pyBodyStartOffset, bodyEnd);
      const range = makeRange(lineStarts, pyStartOffset, lineEndOffset);
      spans.push({
        name: pyName,
        body,
        bodyStartOffset: pyBodyStartOffset,
        startOffset: pyStartOffset,
        endOffset: lineEndOffset,
        range,
      });
      for (let k = currentOffset; k < lineEndOffset && k < maskedChars.length; k++) {
        maskedChars[k] = " ";
      }
      inPython = false;
    } else if (!inPython && /^END_PYTHON\b/.test(upper)) {
      unclosed.push(makeRange(lineStarts, currentOffset, lineEndOffset));
      for (let k = currentOffset; k < lineEndOffset && k < maskedChars.length; k++) {
        maskedChars[k] = " ";
      }
    } else if (inPython) {
      for (let k = currentOffset; k < lineEndOffset && k < maskedChars.length; k++) {
        maskedChars[k] = " ";
      }
    }

    currentOffset = lineEndOffset + 1;
  }

  if (inPython) {
    const endOff = source.length;
    const range = makeRange(lineStarts, pyStartOffset, endOff);
    unclosed.push(range);
    spans.push({
      name: pyName,
      body: source.slice(pyBodyStartOffset, endOff),
      bodyStartOffset: pyBodyStartOffset,
      startOffset: pyStartOffset,
      endOffset: endOff,
      range,
    });
  }

  return {
    spans,
    unclosed,
    maskedSource: maskedChars.join(""),
  };
}

function parseIxPyScript(
  name: string,
  body: string,
  baseOffset: number,
  lineStarts: number[],
  blockRange: IntersectRange,
  isStandalone: boolean,
): IxPyScript {
  const wellSet = new Set<string>();
  const groupSet = new Set<string>();
  const constraints: IxPyConstraint[] = [];
  const actions: IxPyAction[] = [];

  const varTargets = new Map<string, { target: string; kind: "well" | "group" }>();
  const lines = body.split("\n");
  let localOffset = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const hashIdx = rawLine.indexOf("#");
    const codeLine = hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine;
    const trimmed = codeLine.trim();
    const absLineStart = baseOffset + localOffset;
    const lineRange = makeRange(lineStarts, absLineStart, absLineStart + rawLine.length);

    if (trimmed.length > 0) {
      // Track variable assignments: w = fm.get_well("PROD1") or g = get_group('G1')
      const assignWellRe =
        /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?(?:get_well|well)\(\s*["']([^"']+)["']\s*\)/;
      const assignWellMatch = assignWellRe.exec(trimmed);
      if (assignWellMatch?.[1] && assignWellMatch[2]) {
        varTargets.set(assignWellMatch[1], { target: assignWellMatch[2], kind: "well" });
      }

      const assignGroupRe =
        /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?(?:get_group|group)\(\s*["']([^"']+)["']\s*\)/;
      const assignGroupMatch = assignGroupRe.exec(trimmed);
      if (assignGroupMatch?.[1] && assignGroupMatch[2]) {
        varTargets.set(assignGroupMatch[1], { target: assignGroupMatch[2], kind: "group" });
      }

      // Extract explicit well references
      const wellCallRe =
        /(?:\b(?:get_well|well|open_well|shut_well|close_well|set_well_constraint)\(\s*|\bwells\[\s*)["']([^"']+)["']/g;
      let wm: RegExpExecArray | null;
      while ((wm = wellCallRe.exec(codeLine)) !== null) {
        if (wm[1]) wellSet.add(wm[1]);
      }

      // Extract explicit group references
      const groupCallRe = /(?:\b(?:get_group|group|set_group_constraint)\(\s*|\bgroups\[\s*)["']([^"']+)["']/g;
      let gm: RegExpExecArray | null;
      while ((gm = groupCallRe.exec(codeLine)) !== null) {
        if (gm[1]) groupSet.add(gm[1]);
      }

      // Detect obj.set_constraint("BHP", 1800) or FieldManagement.set_constraint("PROD1", "BHP", 1800)
      const twoArgConstraintRe =
        /\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*set_constraint\(\s*["']([^"']+)["']\s*,\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\)/g;
      let cm2: RegExpExecArray | null;
      while ((cm2 = twoArgConstraintRe.exec(codeLine)) !== null) {
        const objName = cm2[1] ?? "";
        const cTypeRaw = cm2[2] ?? "";
        const numVal = Number(cm2[3]);
        const bound = varTargets.get(objName);
        if (bound && Number.isFinite(numVal)) {
          constraints.push({
            target: bound.target,
            targetKind: bound.kind,
            constraintType: normalizeConstraintType(cTypeRaw),
            value: numVal,
            range: lineRange,
          });
        }
      }

      // Detect set_constraint("PROD1", "BHP", 1800) or fm.set_constraint("PROD1", "ORAT", 2500)
      const threeArgConstraintRe =
        /(?:\b[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?set_(?:well_|group_)?constraint\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*,\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/g;
      let cm3: RegExpExecArray | null;
      while ((cm3 = threeArgConstraintRe.exec(codeLine)) !== null) {
        const target = cm3[1] ?? "";
        const cTypeRaw = cm3[2] ?? "";
        const numVal = Number(cm3[3]);
        const isGroupCall = codeLine.includes("set_group_constraint");
        if (target && Number.isFinite(numVal)) {
          if (isGroupCall) {
            groupSet.add(target);
          } else {
            wellSet.add(target);
          }
          constraints.push({
            target,
            targetKind: isGroupCall ? "group" : "well",
            constraintType: normalizeConstraintType(cTypeRaw),
            value: numVal,
            range: lineRange,
          });
        }
      }

      // Detect keyword-argument constraints: set_constraint("PROD1", bhp=1800, orat=2500) or w.set_constraint(bhp=1800)
      const kwCallRe = /\b(?:([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?set_(?:well_|group_)?constraint\(\s*([^)]+)\)/g;
      let kwm: RegExpExecArray | null;
      while ((kwm = kwCallRe.exec(codeLine)) !== null) {
        const receiver = kwm[1] ?? "";
        const argsStr = kwm[2] ?? "";
        if (!argsStr.includes("=")) continue;
        const firstStrMatch = /^\s*["']([^"']+)["']/.exec(argsStr);
        const bound = receiver ? varTargets.get(receiver) : undefined;
        const target = bound?.target ?? firstStrMatch?.[1];
        const targetKind: "well" | "group" = codeLine.includes("set_group_constraint")
          ? "group"
          : (bound?.kind ?? "well");

        if (!bound && firstStrMatch?.[1]) {
          if (targetKind === "group") groupSet.add(firstStrMatch[1]);
          else wellSet.add(firstStrMatch[1]);
        }

        const kvRe =
          /\b(bhp|thp|orat|wrat|grat|lrat|rate|water_cut|gor|min_bhp|max_rate)\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/gi;
        let kvm: RegExpExecArray | null;
        while ((kvm = kvRe.exec(argsStr)) !== null) {
          const kName = kvm[1] ?? "";
          const numVal = Number(kvm[2]);
          if (target && Number.isFinite(numVal)) {
            constraints.push({
              target,
              targetKind,
              constraintType: normalizeConstraintType(kName),
              value: numVal,
              range: lineRange,
            });
          }
        }
      }

      // Detect method shortcuts: w.set_bhp_limit(1800), w.set_oil_rate(2500), w.bhp = 1800
      const shortcutRe =
        /\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:set_)?(bhp|thp|orat|wrat|grat|lrat|rate|bhp_limit|oil_rate|water_rate|gas_rate|liquid_rate)\s*(?:\(\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\)|=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?))/gi;
      let sm: RegExpExecArray | null;
      while ((sm = shortcutRe.exec(codeLine)) !== null) {
        const objName = sm[1] ?? "";
        const propName = sm[2] ?? "";
        const numVal = Number(sm[3] ?? sm[4]);
        const bound = varTargets.get(objName);
        if (bound && Number.isFinite(numVal)) {
          constraints.push({
            target: bound.target,
            targetKind: bound.kind,
            constraintType: normalizeConstraintType(propName),
            value: numVal,
            range: lineRange,
          });
        }
      }

      // Detect well open/shut actions in Python
      const openCallRe = /\bopen_well\(\s*["']([^"']+)["']\s*\)/g;
      let om: RegExpExecArray | null;
      while ((om = openCallRe.exec(codeLine)) !== null) {
        if (om[1]) {
          actions.push({ target: om[1], actionType: "OPEN", range: lineRange });
        }
      }

      const shutCallRe = /\b(?:shut_well|close_well)\(\s*["']([^"']+)["']\s*\)/g;
      let shm: RegExpExecArray | null;
      while ((shm = shutCallRe.exec(codeLine)) !== null) {
        if (shm[1]) {
          actions.push({ target: shm[1], actionType: "SHUT", range: lineRange });
        }
      }

      const objActionRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(open|shut|close)\(\s*\)/g;
      let oam: RegExpExecArray | null;
      while ((oam = objActionRe.exec(codeLine)) !== null) {
        const bound = varTargets.get(oam[1] ?? "");
        const act = (oam[2] ?? "").toUpperCase();
        if (bound) {
          actions.push({
            target: bound.target,
            actionType: act === "CLOSE" ? "SHUT" : act,
            range: lineRange,
          });
        }
      }

      // FieldManagement.add_action / apply_action
      const fmActionRe = /\b(?:add_action|apply_action|set_action)\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']/g;
      let fmm: RegExpExecArray | null;
      while ((fmm = fmActionRe.exec(codeLine)) !== null) {
        if (fmm[1] && fmm[2]) {
          wellSet.add(fmm[1]);
          actions.push({
            target: fmm[1],
            actionType: fmm[2].toUpperCase(),
            range: lineRange,
          });
        }
      }
    }

    localOffset += rawLine.length + 1;
  }

  return {
    name,
    source: body,
    wellRefs: Array.from(wellSet),
    groupRefs: Array.from(groupSet),
    constraints,
    actions,
    range: blockRange,
    isStandalone,
  };
}

function stripLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "#" || (ch === "-" && line[i + 1] === "-")) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseScalarValue(raw: string): string | number | boolean {
  const trimmed = raw.trim().replace(/;$/, "").trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  const lower = trimmed.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (/^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return trimmed;
}

function findMatchingBrace(text: string, openBraceIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseIxfBlocksInRange(
  source: string,
  maskedSource: string,
  startIdx: number,
  endIdx: number,
  lineStarts: number[],
): IxfBlock[] {
  const blocks: IxfBlock[] = [];
  const headerRe =
    /(?:^|\n)[ \t]*([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]+(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_.-]+)))?[ \t]*\{/g;
  headerRe.lastIndex = startIdx;

  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(maskedSource)) !== null) {
    if (m.index >= endIdx) break;
    const rawKind = (m[1] ?? "").toUpperCase();
    const openBraceIdx = maskedSource.indexOf("{", m.index);
    if (openBraceIdx === -1 || openBraceIdx >= endIdx) continue;

    const closeBraceIdx = findMatchingBrace(maskedSource, openBraceIdx);
    const effectiveEnd = closeBraceIdx !== -1 && closeBraceIdx < endIdx ? closeBraceIdx : endIdx;

    const blockStartOffset = m[0].startsWith("\n") ? m.index + 1 : m.index;
    const blockName = m[2] ?? m[3] ?? m[4] ?? "";

    const normalizedKind =
      rawKind === "WELL_DEFINITION"
        ? "WELL"
        : rawKind === "GROUP_DEFINITION"
          ? "GROUP"
          : IXF_BLOCK_KINDS.has(rawKind)
            ? rawKind
            : rawKind;

    const innerStart = openBraceIdx + 1;
    const innerEnd = effectiveEnd;
    const children = parseIxfBlocksInRange(source, maskedSource, innerStart, innerEnd, lineStarts);

    // Collect top-level properties (excluding child block spans)
    const properties: Record<string, string | number | boolean> = {};
    const innerMasked = maskedSource.slice(innerStart, innerEnd);
    const innerLines = innerMasked.split("\n");
    let nestedDepth = 0;
    let nonEmptyContentLines = 0;

    for (const rawLine of innerLines) {
      const cleaned = stripLineComment(rawLine).trim();
      if (cleaned.length === 0) continue;

      const prevDepth = nestedDepth;
      for (const ch of cleaned) {
        if (ch === "{") nestedDepth++;
        else if (ch === "}") nestedDepth = Math.max(0, nestedDepth - 1);
      }

      if (prevDepth === 0 && !cleaned.includes("{") && cleaned !== "}") {
        nonEmptyContentLines++;
        const kvMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:=|:)\s*(.+)$/.exec(cleaned);
        if (kvMatch?.[1] && kvMatch[2] !== undefined) {
          properties[kvMatch[1].toUpperCase()] = parseScalarValue(kvMatch[2]);
        } else {
          const spMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)\s+(.+)$/.exec(cleaned);
          if (spMatch?.[1] && spMatch[2] !== undefined) {
            properties[spMatch[1].toUpperCase()] = parseScalarValue(spMatch[2]);
          }
        }
      }
    }

    const rawBody = source.slice(innerStart, innerEnd);
    const hasEmbeddedPython = /\bSTART_PYTHON\b/i.test(rawBody);
    const isEmpty = children.length === 0 && nonEmptyContentLines === 0 && !hasEmbeddedPython;

    blocks.push({
      kind: normalizedKind,
      name: blockName,
      properties,
      body: rawBody.trim(),
      isEmpty,
      children,
      range: makeRange(lineStarts, blockStartOffset, effectiveEnd + 1),
    });

    headerRe.lastIndex = effectiveEnd + 1;
  }

  return blocks;
}

function walkBlocks(blocks: IxfBlock[], fn: (block: IxfBlock) => void): void {
  for (const b of blocks) {
    fn(b);
    if (b.children.length > 0) {
      walkBlocks(b.children, fn);
    }
  }
}

function extractGruptreeGroups(source: string): string[] {
  const groups: string[] = [];
  const lines = source.split("\n");
  let inGruptree = false;
  for (const rawLine of lines) {
    const cleaned = stripLineComment(rawLine).trim();
    if (!cleaned) continue;
    const upper = cleaned.toUpperCase();
    if (!inGruptree && upper === "GRUPTREE") {
      inGruptree = true;
      continue;
    }
    if (inGruptree) {
      if (cleaned === "/") {
        inGruptree = false;
        continue;
      }
      const tokens = cleaned
        .replace(/\/$/, "")
        .trim()
        .split(/\s+/)
        .map((t) => t.replace(/^['"]|['"]$/g, ""));
      for (const tok of tokens) {
        if (tok && tok !== "1*") groups.push(tok);
      }
    }
  }
  return groups;
}

function applyIxfMetadataToEclipse(eclipse: EclipseDeck, blocks: IxfBlock[], hasRunspec: boolean): void {
  if (!hasRunspec && blocks.length > 0) {
    eclipse.phases.oil = true;
    eclipse.phases.water = true;
  }

  walkBlocks(blocks, (b) => {
    if (b.kind === "MODEL_DEFINITION" && b.name) {
      eclipse.title = b.name;
    }

    if (b.kind === "RESERVOIR_MODEL") {
      const nx = b.properties["NX"];
      const ny = b.properties["NY"];
      const nz = b.properties["NZ"];
      if (typeof nx === "number") eclipse.dimensions.nx = nx;
      if (typeof ny === "number") eclipse.dimensions.ny = ny;
      if (typeof nz === "number") eclipse.dimensions.nz = nz;

      const poro = b.properties["PORO"] ?? b.properties["POROSITY"];
      if (typeof poro === "number") eclipse.grid.poro = poro;

      const permx = b.properties["PERMX"];
      if (typeof permx === "number") eclipse.grid.permX = permx;
      const permy = b.properties["PERMY"];
      if (typeof permy === "number") eclipse.grid.permY = permy;
      const permz = b.properties["PERMZ"];
      if (typeof permz === "number") eclipse.grid.permZ = permz;

      const pInit = b.properties["INITIAL_PRESSURE"] ?? b.properties["PRESSURE"];
      if (typeof pInit === "number") eclipse.solution.initialPressure = pInit;
    }

    if (b.kind === "WELL" && b.name && !eclipse.wells.has(b.name)) {
      const groupProp = b.properties["GROUP"];
      const iProp = b.properties["I"];
      const jProp = b.properties["J"];
      const phaseProp = b.properties["PHASE"] ?? b.properties["PREFERRED_PHASE"];
      const bhpProp = b.properties["BHP"] ?? b.properties["BHP_LIMIT"];
      const oratProp = b.properties["ORAT"] ?? b.properties["OIL_RATE"];
      const phaseStr = typeof phaseProp === "string" ? phaseProp.toUpperCase() : "OIL";
      const preferredPhase: EclipseWell["preferredPhase"] =
        phaseStr === "WATER" || phaseStr === "GAS" ? phaseStr : "OIL";

      const well: EclipseWell = {
        name: b.name,
        group: typeof groupProp === "string" ? groupProp : "FIELD",
        i: typeof iProp === "number" ? iProp : 1,
        j: typeof jProp === "number" ? jProp : 1,
        refDepth: typeof b.properties["REF_DEPTH"] === "number" ? b.properties["REF_DEPTH"] : 5000.0,
        preferredPhase,
        completions: [],
        range: b.range,
      };
      if (typeof bhpProp === "number" || typeof oratProp === "number") {
        well.productionControl = {
          status: "OPEN",
          controlMode: typeof oratProp === "number" ? "ORAT" : "BHP",
          oilRate: typeof oratProp === "number" ? oratProp : 1000.0,
          waterRate: 0.0,
          gasRate: 0.0,
          liquidRate: typeof oratProp === "number" ? oratProp : 1000.0,
          bhpLimit: typeof bhpProp === "number" ? bhpProp : 2000.0,
        };
      }
      eclipse.wells.set(b.name, well);
    }
  });
}

export function parseIntersect(source: string, filename?: string): IntersectDeck {
  const lineStarts = computeLineStarts(source);
  const lowerFilename = filename?.toLowerCase() ?? "";

  const hasEclipseMarkers = ECLIPSE_MARKERS_RE.test(source);
  const hasIxfMarkers = IXF_MARKERS_RE.test(source);
  const hasPythonMarkers = PYTHON_IXPY_RE.test(source);
  const isPureIxpy = lowerFilename.endsWith(".ixpy") || (!hasEclipseMarkers && !hasIxfMarkers && hasPythonMarkers);

  if (isPureIxpy) {
    const emptyEclipse = parseEclipse("", filename);
    emptyEclipse.phases.oil = true;
    const fullRange = makeRange(lineStarts, 0, source.length);
    const scriptName = filename
      ? (filename
          .split(/[\\/]/)
          .pop()
          ?.replace(/\.[^.]+$/, "") ?? "IxPyScript")
      : "IxPyScript";
    const script = parseIxPyScript(scriptName, source, 0, lineStarts, fullRange, true);

    return {
      eclipse: emptyEclipse,
      format: "ixf",
      isStandaloneIxpy: true,
      ixfBlocks: [],
      ixpyScripts: [script],
      groups: new Set<string>(),
      ixfWells: new Set<string>(),
      unclosedPythonBlocks: [],
      sourceFile: filename,
    };
  }

  const { spans, unclosed, maskedSource } = extractPythonSpans(source, lineStarts);
  const ixfBlocks = parseIxfBlocksInRange(source, maskedSource, 0, maskedSource.length, lineStarts);
  const format: "data" | "ixf" = lowerFilename.endsWith(".ixf") || ixfBlocks.length > 0 ? "ixf" : "data";

  // Mask out top-level IXF { ... } blocks before passing card-deck records to parseEclipse
  // so IXF key=value properties (e.g. PORO = 0.25) do not overwrite ECLIPSE card keywords.
  const eclipseChars = maskedSource.split("");
  for (const block of ixfBlocks) {
    if (block.range) {
      for (let i = block.range.startOffset; i < block.range.endOffset && i < eclipseChars.length; i++) {
        if (eclipseChars[i] !== "\n") {
          eclipseChars[i] = " ";
        }
      }
    }
  }
  const eclipseCleanText = eclipseChars.join("").replace(/[{}]/g, " ");
  const eclipse = parseEclipse(eclipseCleanText, filename);
  const hasRunspec = /^\s*RUNSPEC\b/im.test(maskedSource);
  applyIxfMetadataToEclipse(eclipse, ixfBlocks, hasRunspec);

  const groups = new Set<string>();
  const ixfWells = new Set<string>();

  for (const well of eclipse.wells.values()) {
    if (well.group) groups.add(well.group);
  }
  for (const g of extractGruptreeGroups(maskedSource)) {
    groups.add(g);
  }

  const blockConstraints: IxPyConstraint[] = [];
  const blockActions: IxPyAction[] = [];

  walkBlocks(ixfBlocks, (b) => {
    if (b.kind === "WELL" && b.name) {
      ixfWells.add(b.name);
      const grp = b.properties["GROUP"];
      if (typeof grp === "string" && grp) groups.add(grp);
    } else if (b.kind === "GROUP" && b.name) {
      groups.add(b.name);
    } else if (b.kind === "WELL_CONSTRAINT") {
      const targetProp = b.properties["WELL"] ?? b.properties["TARGET"];
      const target = typeof targetProp === "string" ? targetProp : b.name || "UNKNOWN";
      if (target && target !== "UNKNOWN") {
        // Note: WELL_CONSTRAINT targets a well; do not auto-declare it in ixfWells
      }
      for (const [k, v] of Object.entries(b.properties)) {
        if (typeof v === "number") {
          const cType = normalizeConstraintType(k);
          if (cType !== "CUSTOM" || k === "BHP" || k === "RATE") {
            blockConstraints.push({
              target,
              targetKind: "well",
              constraintType: cType,
              value: v,
              range: b.range,
            });
          }
        }
      }
    } else if (b.kind === "FM_ACTION") {
      const targetProp = b.properties["TARGET"] ?? b.properties["WELL"];
      const target = typeof targetProp === "string" ? targetProp : b.name || "UNKNOWN";
      const actProp = b.properties["ACTION"] ?? b.properties["STATUS"] ?? b.properties["TYPE"];
      const actionType =
        typeof actProp === "string"
          ? actProp.toUpperCase()
          : b.properties["BHP"] !== undefined
            ? "SET_BHP"
            : "FM_ACTION";
      const valProp = b.properties["VALUE"] ?? b.properties["BHP"] ?? b.properties["ORAT"];
      blockActions.push({
        id: b.name || undefined,
        target,
        actionType,
        value: typeof valProp === "number" || typeof valProp === "string" ? valProp : undefined,
        range: b.range,
      });
    }
  });

  const ixpyScripts: IxPyScript[] = spans.map((sp) =>
    parseIxPyScript(sp.name, sp.body, sp.bodyStartOffset, lineStarts, sp.range, false),
  );

  // Attach IXF WELL_CONSTRAINT / FM_ACTION metadata into a synthetic script entry if present
  // without embedded START_PYTHON, or onto the first script if helpful; keep separate or merge cleanly:
  if (blockConstraints.length > 0 || blockActions.length > 0) {
    if (ixpyScripts.length > 0 && ixpyScripts[0]) {
      ixpyScripts[0].constraints.push(...blockConstraints);
      ixpyScripts[0].actions.push(...blockActions);
    } else {
      ixpyScripts.push({
        name: "IXF_FieldManagement",
        source: "",
        wellRefs: [],
        groupRefs: [],
        constraints: blockConstraints,
        actions: blockActions,
        range: ixfBlocks[0]?.range,
        isStandalone: false,
      });
    }
  }

  return {
    eclipse,
    format,
    isStandaloneIxpy: false,
    ixfBlocks,
    ixpyScripts,
    groups,
    ixfWells,
    unclosedPythonBlocks: unclosed,
    sourceFile: filename,
  };
}

export function serializeIntersect(deck: IntersectDeck): string {
  const lines: string[] = [];
  if (deck.ixfBlocks.length > 0) {
    for (const block of deck.ixfBlocks) {
      lines.push(`${block.kind}${block.name ? ` "${block.name}"` : ""} {`);
      for (const [k, v] of Object.entries(block.properties)) {
        const rendered = typeof v === "string" ? `"${v}"` : String(v);
        lines.push(`  ${k} = ${rendered}`);
      }
      lines.push(`}`);
      lines.push(``);
    }
  }
  for (const script of deck.ixpyScripts) {
    if (script.source.trim().length > 0) {
      if (!script.isStandalone) lines.push(`START_PYTHON`);
      lines.push(script.source.trimEnd());
      if (!script.isStandalone) lines.push(`END_PYTHON`);
      lines.push(``);
    }
  }
  return lines.join("\n");
}
