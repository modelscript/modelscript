// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared CST session, span resolution, layout estimation, and RAW section insertion helpers
 * used by PSS/E diagram writeback and structural edit planners.
 */

import { CstDocumentSession, CstTransaction, type CstIncrementalParser } from "@modelscript/dsl/unparser";
import { getPsseWasmParser } from "../parser/wasm-loader.js";
import type { PsseCase, SourceSpan, TransformerRecord } from "../types.js";

export function createPsseCstSession(text: string, uri = "file:///case.raw"): CstDocumentSession {
  let parser: CstIncrementalParser | null = null;
  try {
    parser = getPsseWasmParser() as unknown as CstIncrementalParser;
  } catch {
    parser = null;
  }
  return new CstDocumentSession({ uri, text, parser });
}

export function formatTransformerRecord(t: TransformerRecord): string {
  const lines: string[] = [
    `${t.i}, ${t.j}, ${t.k}, '${t.ckt}', ${t.cw}, ${t.cz ?? 1}, ${t.cm}, ${t.mag1.toFixed(5)}, ${t.mag2.toFixed(5)}, ${t.nmetr}, '${t.name}', ${t.stat}`,
    t.k !== 0
      ? `${t.r12.toFixed(5)}, ${t.x12.toFixed(5)}, ${t.sbase12.toFixed(2)}, ${(t.r23 ?? 0).toFixed(5)}, ${(t.x23 ?? 0.0001).toFixed(5)}, ${(t.sbase23 ?? t.sbase12).toFixed(2)}, ${(t.r31 ?? 0).toFixed(5)}, ${(t.x31 ?? 0.0001).toFixed(5)}, ${(t.sbase31 ?? t.sbase12).toFixed(2)}, ${(t.vmstar ?? 1).toFixed(4)}, ${(t.anstar ?? 0).toFixed(4)}`
      : `${t.r12.toFixed(5)}, ${t.x12.toFixed(5)}, ${t.sbase12.toFixed(2)}`,
    `${t.windv1.toFixed(4)}, ${t.nomv1.toFixed(2)}, ${t.ang1.toFixed(2)}, ${t.rata1.toFixed(2)}, ${t.ratb1.toFixed(2)}, ${t.ratc1.toFixed(2)}, ${t.cod1}, ${t.cont1}, ${t.rma1.toFixed(4)}, ${t.rmi1.toFixed(4)}, ${t.vma1.toFixed(4)}, ${t.vmi1.toFixed(4)}, ${t.ntp1}, ${t.tab1}, ${t.cr1.toFixed(5)}, ${t.cx1.toFixed(5)}, ${t.cnxa1.toFixed(2)}`,
    `${t.windv2.toFixed(4)}, ${t.nomv2.toFixed(2)}`,
  ];
  if (t.k !== 0) {
    lines.push(`${(t.windv3 ?? 1.0).toFixed(4)}, ${(t.nomv3 ?? 0.0).toFixed(2)}`);
  }
  return lines.join("\n");
}

export function upsertLineTrailingCommentTag(
  tx: CstTransaction,
  lineStartOffset: number,
  lineEndOffset: number,
  tagRegex: RegExp,
  formattedTag: string,
): void {
  const source = tx.session.text;
  const lineSlice = source.slice(lineStartOffset, lineEndOffset);
  const existing = tagRegex.exec(lineSlice);
  if (existing) {
    tx.replaceRange(
      lineStartOffset + existing.index,
      lineStartOffset + existing.index + existing[0].length,
      formattedTag,
    );
    return;
  }
  let inSingle = false;
  let inDouble = false;
  let hasSlash = false;
  for (let i = 0; i < lineSlice.length; i++) {
    const ch = lineSlice[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "/" && !inSingle && !inDouble) {
      hasSlash = true;
      break;
    }
  }
  let trimEnd = lineEndOffset;
  while (trimEnd > lineStartOffset && (source[trimEnd - 1] === " " || source[trimEnd - 1] === "\t")) {
    trimEnd--;
  }
  tx.replaceRange(trimEnd, lineEndOffset, hasSlash ? ` ${formattedTag}` : ` / ${formattedTag}`);
}

export function normalizeWireOrComponentCellId(id: string): string {
  if (id.startsWith("wire_bus_") && id.includes("_to_")) {
    return id.slice(id.indexOf("_to_") + 4);
  }
  if (id.startsWith("wire_") && id.includes("_to_bus_")) {
    return id.slice(5, id.indexOf("_to_bus_"));
  }
  return id;
}

export function findSpansForPsseCellId(psseCase: PsseCase, rawId: string): SourceSpan[] {
  const cellId = normalizeWireOrComponentCellId(rawId);
  const out: SourceSpan[] = [];
  const push = (sp?: SourceSpan) => {
    if (sp && sp.startOffset !== undefined && sp.endOffset !== undefined) out.push(sp);
  };

  if (cellId.startsWith("bus_")) {
    const busId = Number.parseInt(cellId.slice(4), 10);
    push(psseCase.buses.get(busId)?.span);
    for (const l of psseCase.loads) if (l.i === busId) push(l.span);
    for (const g of psseCase.generators) if (g.i === busId) push(g.span);
    for (const s of psseCase.fixedShunts) if (s.i === busId) push(s.span);
    for (const s of psseCase.switchedShunts) if (s.i === busId) push(s.span);
    for (const b of psseCase.branches) if (b.i === busId || Math.abs(b.j) === busId) push(b.span);
    for (const t of psseCase.transformers) {
      if (t.i === busId || t.j === busId || t.k === busId) push(t.span);
    }
    for (const dc of psseCase.twoTerminalDc) {
      if (dc.ipr === busId || dc.ipi === busId) push(dc.span);
    }
    for (const vsc of psseCase.vscDc) {
      if (vsc.ibus1 === busId || vsc.ibus2 === busId) push(vsc.span);
    }
  } else if (cellId.startsWith("load_")) {
    const parts = cellId.split("_");
    const busId = Number.parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    push(psseCase.loads.find((l) => l.i === busId && (!ckt || l.id.trim() === ckt))?.span);
  } else if (cellId.startsWith("gen_")) {
    const parts = cellId.split("_");
    const busId = Number.parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    push(psseCase.generators.find((g) => g.i === busId && (!ckt || g.id.trim() === ckt))?.span);
  } else if (cellId.startsWith("shunt_")) {
    const parts = cellId.split("_");
    const busId = Number.parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    push(psseCase.fixedShunts.find((s) => s.i === busId && (!ckt || s.id.trim() === ckt))?.span);
  } else if (cellId.startsWith("swshunt_")) {
    const parts = cellId.split("_");
    const busId = Number.parseInt(parts[1] ?? "0", 10);
    push(psseCase.switchedShunts.find((s) => s.i === busId)?.span);
  } else if (cellId.startsWith("branch_") || cellId.startsWith("line_")) {
    const parts = cellId.split("_");
    const iBus = Math.abs(Number.parseInt(parts[1] ?? "0", 10));
    const jBus = Math.abs(Number.parseInt(parts[2] ?? "0", 10));
    const ckt = parts[3]?.trim();
    push(
      psseCase.branches.find(
        (b) =>
          ((b.i === iBus && Math.abs(b.j) === jBus) || (b.i === jBus && Math.abs(b.j) === iBus)) &&
          (!ckt || b.ckt.trim() === ckt),
      )?.span,
    );
  } else if (cellId.startsWith("xfmr_")) {
    const isW3Leg = cellId.endsWith("_w3");
    const norm = isW3Leg ? cellId.slice(0, -3) : cellId;
    const parts = norm.split("_");
    const iBus = Math.abs(Number.parseInt(parts[1] ?? "0", 10));
    const jBus = Math.abs(Number.parseInt(parts[2] ?? "0", 10));
    const ckt = parts[3]?.trim();
    push(
      psseCase.transformers.find(
        (x) =>
          ((x.i === iBus && (x.j === jBus || x.k === jBus)) || (x.j === iBus && (x.i === jBus || x.k === jBus))) &&
          (!ckt || x.ckt.trim() === ckt),
      )?.span,
    );
  } else if (cellId.startsWith("hvdc_")) {
    const rest = cellId.replace(/^hvdc_(?:rec_|inv_)?/, "");
    const parts = rest.split("_");
    const iBus = Number.parseInt(parts[0] ?? "0", 10);
    const jBus = Number.parseInt(parts[1] ?? "0", 10);
    const dcName = parts.slice(2).join("_");
    push(
      psseCase.twoTerminalDc.find(
        (d) => (dcName && (d.name === dcName || String(d.i ?? "") === dcName)) || (d.ipr === iBus && d.ipi === jBus),
      )?.span,
    );
  } else if (cellId.startsWith("vscdc_")) {
    const rest = cellId.replace(/^vscdc_(?:rec_|inv_)?/, "");
    const parts = rest.split("_");
    const iBus = Number.parseInt(parts[0] ?? "0", 10);
    const jBus = Number.parseInt(parts[1] ?? "0", 10);
    const dcName = parts.slice(2).join("_");
    push(psseCase.vscDc.find((d) => (dcName && d.name === dcName) || (d.ibus1 === iBus && d.ibus2 === jBus))?.span);
  }
  return out;
}

export const isPsseEdgeCellId = (id: string): boolean =>
  id.startsWith("branch_") ||
  id.startsWith("line_") ||
  id.startsWith("xfmr_") ||
  id.startsWith("wire_") ||
  id.startsWith("hvdc_") ||
  id.startsWith("vscdc_");

export const isPsseAttachedEquipmentId = (id: string): boolean =>
  id.startsWith("gen_") || id.startsWith("load_") || id.startsWith("shunt_") || id.startsWith("swshunt_");

export function stripPsseLibraryPrefix(className: string): string {
  return className
    .replace(/^__LIB__:[^/]+\//, "")
    .replace(/^__LIB__:/, "")
    .replace(/^PSSEDynamics\./i, "")
    .replace(/^PSS\/E\./i, "")
    .trim();
}

export function normalizePsseComponentKind(
  className: string,
):
  | "bus_pq"
  | "bus_pv"
  | "bus_slack"
  | "load"
  | "fixed_shunt"
  | "switched_shunt"
  | "branch"
  | "xfmr_2w"
  | "xfmr_3w"
  | "hvdc"
  | "vscdc"
  | "generator" {
  const lower = stripPsseLibraryPrefix(className).toLowerCase();
  if (lower === "psse:bus_slack" || lower === "bus_slack" || lower === "slackbus") return "bus_slack";
  if (lower === "psse:bus_pv" || lower === "bus_pv" || lower === "pvbus") return "bus_pv";
  if (lower === "psse:bus_pq" || lower === "bus_pq" || lower === "pqbus" || lower === "bus") return "bus_pq";
  if (lower === "psse:load" || lower === "load") return "load";
  if (lower === "psse:switched_shunt" || lower === "switched_shunt" || lower === "switchedshunt") {
    return "switched_shunt";
  }
  if (
    lower === "psse:fixed_shunt" ||
    lower === "fixed_shunt" ||
    lower === "fixedshunt" ||
    lower.includes("svc") ||
    lower.includes("shunt")
  ) {
    return "fixed_shunt";
  }
  if (lower === "psse:branch" || lower === "branch" || lower === "line") return "branch";
  if (
    lower === "psse:xfmr_3w" ||
    lower === "xfmr_3w" ||
    lower === "transformer3w" ||
    lower === "threewindingtransformer"
  ) {
    return "xfmr_3w";
  }
  if (
    lower === "psse:xfmr_2w" ||
    lower === "xfmr_2w" ||
    lower === "transformer" ||
    lower === "transformer2w" ||
    lower === "twowindingtransformer"
  ) {
    return "xfmr_2w";
  }
  if (lower === "psse:vscdc" || lower === "vscdc" || lower === "vscdclink" || lower === "vschvdc") return "vscdc";
  if (lower === "psse:hvdc" || lower === "hvdc" || lower === "hvdclink" || lower === "twoterminaldc") return "hvdc";
  return "generator";
}

export function computeEffectiveBusPositions(psseCase: PsseCase): Map<number, { x: number; y: number }> {
  const busCoords = new Map<number, { x: number; y: number }>();
  const busList = Array.from(psseCase.buses.values());
  const unpositionedBuses = busList.filter((b) => !(b.position?.x !== undefined && b.position?.y !== undefined));

  const tier1: typeof busList = [];
  const tier2: typeof busList = [];
  const tier3: typeof busList = [];
  const tier4: typeof busList = [];
  const tier5: typeof busList = [];

  for (const b of unpositionedBuses) {
    if (b.baseKv >= 345) tier1.push(b);
    else if (b.baseKv >= 161) tier2.push(b);
    else if (b.baseKv >= 100) tier3.push(b);
    else if (b.baseKv >= 50) tier4.push(b);
    else tier5.push(b);
  }

  const rawTiers = [tier1, tier2, tier3, tier4, tier5].filter((t) => t.length > 0);
  const maxCols =
    unpositionedBuses.length <= 16
      ? 4
      : Math.min(32, Math.max(6, Math.ceil(Math.sqrt(unpositionedBuses.length * 2.2))));
  const rows: (typeof busList)[] = [];
  for (const tier of rawTiers) {
    if (tier.length <= maxCols) {
      rows.push([...tier]);
    } else {
      const perRow = Math.min(maxCols, Math.ceil(tier.length / Math.ceil(tier.length / maxCols)));
      for (let i = 0; i < tier.length; i += perRow) {
        rows.push(tier.slice(i, i + perRow));
      }
    }
  }

  const neighbors = new Map<number, number[]>();
  const addNeighbor = (u: number, v: number): void => {
    if (!u || !v || u === v) return;
    let lu = neighbors.get(u);
    if (!lu) {
      lu = [];
      neighbors.set(u, lu);
    }
    if (!lu.includes(v)) lu.push(v);
    let lv = neighbors.get(v);
    if (!lv) {
      lv = [];
      neighbors.set(v, lv);
    }
    if (!lv.includes(u)) lv.push(u);
  };

  for (const br of psseCase.branches) {
    if (br.st === 1) addNeighbor(br.i, Math.abs(br.j));
  }
  for (const t of psseCase.transformers) {
    if (t.stat !== 0) {
      addNeighbor(t.i, t.j);
      if (t.k) {
        addNeighbor(t.i, t.k);
        addNeighbor(t.j, t.k);
      }
    }
  }

  if (rows.length > 1 || (rows[0]?.length ?? 0) > 2) {
    const getRowPosMap = (): Map<number, { row: number; col: number }> => {
      const map = new Map<number, { row: number; col: number }>();
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r]!;
        for (let c = 0; c < row.length; c++) {
          map.set(row[c]!.i, { row: r, col: c });
        }
      }
      return map;
    };
    for (let pass = 0; pass < 4; pass++) {
      for (let r = 1; r < rows.length; r++) {
        const posMap = getRowPosMap();
        const row = rows[r]!;
        if (row.length <= 1) continue;
        const weights = new Map<number, number>();
        row.forEach((b, idx) => {
          const adjCols: number[] = [];
          for (const nb of neighbors.get(b.i) ?? []) {
            const p = posMap.get(nb);
            if (p && p.row <= r) adjCols.push(p.col);
          }
          weights.set(b.i, adjCols.length > 0 ? adjCols.reduce((a, v) => a + v, 0) / adjCols.length : idx);
        });
        row.sort((a, b) => (weights.get(a.i) ?? 0) - (weights.get(b.i) ?? 0) || a.i - b.i);
      }
      for (let r = rows.length - 2; r >= 0; r--) {
        const posMap = getRowPosMap();
        const row = rows[r]!;
        if (row.length <= 1) continue;
        const weights = new Map<number, number>();
        row.forEach((b, idx) => {
          const adjCols: number[] = [];
          for (const nb of neighbors.get(b.i) ?? []) {
            const p = posMap.get(nb);
            if (p && p.row >= r) adjCols.push(p.col);
          }
          weights.set(b.i, adjCols.length > 0 ? adjCols.reduce((a, v) => a + v, 0) / adjCols.length : idx);
        });
        row.sort((a, b) => (weights.get(a.i) ?? 0) - (weights.get(b.i) ?? 0) || a.i - b.i);
      }
    }
  }

  const startY = 180;
  const rowSpacingY = 340;
  const busSpacingX = 480;
  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const rowBuses = rows[rIdx]!;
    const yBase = startY + rIdx * rowSpacingY;
    const rowWidth = (rowBuses.length - 1) * busSpacingX;
    const startX = Math.max(200, Math.round(620 - rowWidth / 2) + (rIdx % 2 === 1 && rowBuses.length > 1 ? 45 : 0));
    for (let bIdx = 0; bIdx < rowBuses.length; bIdx++) {
      busCoords.set(rowBuses[bIdx]!.i, { x: startX + bIdx * busSpacingX, y: yBase });
    }
  }

  for (const b of busList) {
    if (b.position?.x !== undefined && b.position?.y !== undefined) {
      busCoords.set(b.i, { x: b.position.x, y: b.position.y });
    }
  }
  return busCoords;
}

export function findNearestBusInCase(
  psseCase: PsseCase,
  existingBusIds: number[],
  effectiveBusPositions: Map<number, { x: number; y: number }>,
  rx: number,
  ry: number,
  hasPos: boolean,
  predicate?: (busId: number) => boolean,
): number {
  const candidates = predicate ? existingBusIds.filter(predicate) : existingBusIds;
  const pool = candidates.length > 0 ? candidates : existingBusIds;
  if (hasPos) {
    let bestId: number | undefined;
    let bestDist = Infinity;
    for (const id of pool) {
      const pos = effectiveBusPositions.get(id) ?? psseCase.buses.get(id)?.position;
      if (!pos) continue;
      const d = Math.hypot(pos.x - rx, pos.y - ry);
      if (d < bestDist) {
        bestDist = d;
        bestId = id;
      }
    }
    if (bestId !== undefined) return bestId;
  }
  return pool[0] ?? existingBusIds[existingBusIds.length - 1] ?? 1;
}

export function findNearestBusesInCase(
  psseCase: PsseCase,
  existingBusIds: number[],
  effectiveBusPositions: Map<number, { x: number; y: number }>,
  rx: number,
  ry: number,
  hasPos: boolean,
  count: number,
): number[] {
  if (hasPos) {
    const withPos = existingBusIds
      .map((id) => ({ id, pos: effectiveBusPositions.get(id) ?? psseCase.buses.get(id)?.position }))
      .filter((item): item is { id: number; pos: { x: number; y: number } } => Boolean(item.pos))
      .sort((a, b) => Math.hypot(a.pos.x - rx, a.pos.y - ry) - Math.hypot(b.pos.x - rx, b.pos.y - ry))
      .map((item) => item.id);
    if (withPos.length >= count) return withPos.slice(0, count);
  }
  return existingBusIds.slice(0, count);
}

export function findRawSectionInsertOffset(
  sourceText: string,
  sectionBeginPattern: RegExp,
  sectionEndPattern: RegExp,
  canonicalSectionIndex?: number,
): number | null {
  const lines = sourceText.split(/\r?\n/);

  // Pass 1: Standard PSS/E RAW files use `0 / END OF <SECTION> DATA` terminators without BEGIN comments
  for (let idx = 0, offset = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (/^0(?:\s|\/|$)/.test(trimmed) && sectionEndPattern.test(trimmed)) {
      return offset;
    }
    offset += line.length + (sourceText[offset + line.length] === "\r" ? 2 : 1);
  }

  // Pass 2: Explicit `BEGIN <SECTION>` marker followed by a `0` terminator
  let inSection = false;
  for (let idx = 0, offset = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!inSection && sectionBeginPattern.test(trimmed)) {
      inSection = true;
    } else if (
      inSection &&
      /^0(?:\s|\/|$)/.test(trimmed) &&
      (sectionEndPattern.test(trimmed) || /END OF /i.test(trimmed) || trimmed === "0")
    ) {
      return offset;
    }
    offset += line.length + (sourceText[offset + line.length] === "\r" ? 2 : 1);
  }

  // Pass 3: Bare `0` section terminators without comments, tracked by canonical PSS/E RAW section index
  if (canonicalSectionIndex !== undefined) {
    let idx = 0;
    let offset = 0;
    const advance = () => {
      const l = lines[idx]!;
      offset += l.length + (sourceText[offset + l.length] === "\r" ? 2 : 1);
      idx++;
    };
    while (idx < lines.length) {
      const t = lines[idx]!.trim();
      if (t.length > 0 && !t.startsWith("/") && !t.startsWith("@!")) break;
      advance();
    }
    const isTerminator = (t: string) => /^0(?:\s|\/|$)/.test(t) || /^Q(?:\s|\/|$)/i.test(t);
    const isLikelyBus = (t: string) => {
      const parts = t.split(",").map((p) => p.trim());
      if (parts.length < 7) return false;
      const busNum = Number(parts[0]);
      const baseKv = Number(parts[2]);
      const ide = Number(parts[3]);
      return (
        Number.isInteger(busNum) &&
        busNum > 0 &&
        Number.isFinite(baseKv) &&
        baseKv >= 0 &&
        (ide === 1 || ide === 2 || ide === 3 || ide === 4)
      );
    };

    let headerRev = 33;
    if (idx < lines.length) {
      const firstT = lines[idx]!.trim();
      if (!isTerminator(firstT) && !isLikelyBus(firstT)) {
        const hdrFields = firstT
          .split("/")[0]!
          .split(",")
          .map((p) => p.trim());
        const revField = Number(hdrFields[2]);
        if (Number.isFinite(revField) && hdrFields[2]) headerRev = revField;
        else if (hdrFields.length <= 2) headerRev = 29;
        const headerIdx = idx;
        advance();
        for (let tStep = 0; tStep < 2 && idx < lines.length && idx <= headerIdx + 2; tStep++) {
          const lt = lines[idx]!.trim();
          if (lt.startsWith("@!") || isTerminator(lt) || isLikelyBus(lt)) break;
          advance();
        }
      }
    }

    let section = 0;
    while (idx < lines.length) {
      const trimmed = lines[idx]!.trim();
      if (/^Q(?:\s|\/|$)/i.test(trimmed)) break;
      if (trimmed.length === 0 || trimmed.startsWith("/") || trimmed.startsWith("@!")) {
        if (trimmed.toUpperCase().includes("BEGIN SUBSTATION")) section = 18;
        advance();
        continue;
      }
      if (/^0(?:\s|\/|$)/.test(trimmed)) {
        if (section === canonicalSectionIndex) {
          return offset;
        }
        const slashIdx = trimmed.indexOf("/");
        const commentUpper = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).toUpperCase();
        if (commentUpper.includes("BEGIN BUS")) section = 0;
        else if (commentUpper.includes("BEGIN LOAD")) section = 1;
        else if (commentUpper.includes("BEGIN FIXED SHUNT")) section = 2;
        else if (commentUpper.includes("BEGIN GENERATOR")) section = 3;
        else if (commentUpper.includes("BEGIN SYSTEM SWITCHING DEVICE")) section = 20;
        else if (commentUpper.includes("BEGIN BRANCH") || commentUpper.includes("BEGIN NON-TRANSFORMER")) section = 4;
        else if (commentUpper.includes("BEGIN TRANSFORMER")) section = 5;
        else if (commentUpper.includes("BEGIN AREA")) section = 6;
        else if (commentUpper.includes("BEGIN TWO-TERMINAL DC")) section = 7;
        else if (commentUpper.includes("BEGIN VSC DC")) section = 8;
        else if (commentUpper.includes("BEGIN IMPEDANCE CORRECTION")) section = 9;
        else if (commentUpper.includes("BEGIN MULTI-TERMINAL DC")) section = 10;
        else if (commentUpper.includes("BEGIN MULTI-SECTION LINE")) section = 11;
        else if (commentUpper.includes("BEGIN ZONE")) section = 12;
        else if (commentUpper.includes("BEGIN INTER-AREA TRANSFER")) section = 13;
        else if (commentUpper.includes("BEGIN OWNER")) section = 14;
        else if (commentUpper.includes("BEGIN FACTS")) section = 15;
        else if (commentUpper.includes("BEGIN SWITCHED SHUNT")) section = 16;
        else if (commentUpper.includes("END OF SYSTEM SWITCHING DEVICE")) section = 5;
        else if (commentUpper.includes("END OF VSC DC")) section = 9;
        else if (commentUpper.includes("END OF OWNER")) section = 15;
        else if (commentUpper.includes("END OF FACTS")) section = 16;
        else if (commentUpper.includes("END OF SWITCHED SHUNT")) section = 17;
        else if (commentUpper.includes("BEGIN SUBSTATION")) section = 18;
        else if (commentUpper.includes("END OF SUBSTATION DATA")) section = 19;
        else if (section === 1 && headerRev <= 30) section = 3;
        else section += 1;
      }
      advance();
    }
  }

  return null;
}

const CANONICAL_RAW_SECTION_NAMES: readonly string[] = [
  "BUS",
  "LOAD",
  "FIXED SHUNT",
  "GENERATOR",
  "BRANCH",
  "TRANSFORMER",
  "AREA INTERCHANGE",
  "TWO-TERMINAL DC",
  "VSC DC",
  "IMPEDANCE CORRECTION",
  "MULTI-TERMINAL DC",
  "MULTI-SECTION LINE",
  "ZONE",
  "INTER-AREA TRANSFER",
  "OWNER",
  "FACTS DEVICES",
  "SWITCHED SHUNT",
];

function detectNextMissingRawSectionIndex(sourceText: string): { nextSection: number; headerRev: number } {
  const lines = sourceText.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length) {
    const t = lines[idx]!.trim();
    if (t.length > 0 && !t.startsWith("/") && !t.startsWith("@!")) break;
    idx++;
  }
  let headerRev = 33;
  if (idx < lines.length) {
    const hdrFields = lines[idx]!.trim()
      .split("/")[0]!
      .split(",")
      .map((p) => p.trim());
    const revField = Number(hdrFields[2]);
    if (Number.isFinite(revField) && hdrFields[2]) headerRev = revField;
    else if (hdrFields.length <= 2) headerRev = 29;
    idx++;
    for (let tStep = 0; tStep < 2 && idx < lines.length; tStep++) {
      const lt = lines[idx]!.trim();
      if (lt.startsWith("@!") || /^0(?:\s|\/|$)/.test(lt) || /^Q(?:\s|\/|$)/i.test(lt)) break;
      idx++;
    }
  }
  let section = 0;
  for (; idx < lines.length; idx++) {
    const trimmed = lines[idx]!.trim();
    if (/^Q(?:\s|\/|$)/i.test(trimmed)) break;
    if (!/^0(?:\s|\/|$)/.test(trimmed)) continue;
    const slashIdx = trimmed.indexOf("/");
    const commentUpper = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).toUpperCase();
    if (commentUpper.includes("END OF BUS")) section = 1;
    else if (commentUpper.includes("END OF LOAD")) section = headerRev <= 30 ? 3 : 2;
    else if (commentUpper.includes("END OF FIXED SHUNT")) section = 3;
    else if (commentUpper.includes("END OF GENERATOR")) section = 4;
    else if (commentUpper.includes("END OF BRANCH") || commentUpper.includes("END OF NON-TRANSFORMER")) section = 5;
    else if (commentUpper.includes("END OF TRANSFORMER")) section = 6;
    else if (commentUpper.includes("END OF AREA")) section = 7;
    else if (commentUpper.includes("END OF TWO-TERMINAL DC")) section = 8;
    else if (commentUpper.includes("END OF VSC DC")) section = 9;
    else if (commentUpper.includes("END OF IMPEDANCE")) section = 10;
    else if (commentUpper.includes("END OF MULTI-TERMINAL")) section = 11;
    else if (commentUpper.includes("END OF MULTI-SECTION")) section = 12;
    else if (commentUpper.includes("END OF ZONE")) section = 13;
    else if (commentUpper.includes("END OF INTER-AREA")) section = 14;
    else if (commentUpper.includes("END OF OWNER")) section = 15;
    else if (commentUpper.includes("END OF FACTS")) section = 16;
    else if (commentUpper.includes("END OF SWITCHED SHUNT")) section = 17;
    else if (section === 1 && headerRev <= 30) section = 3;
    else section += 1;
  }
  return { nextSection: section, headerRev };
}

export function buildCanonicalMissingSectionBlock(
  sourceText: string,
  targetSectionIndex: number,
  recordText: string,
  fallbackSectionName?: string,
): string {
  const { nextSection, headerRev } = detectNextMissingRawSectionIndex(sourceText);
  const lines: string[] = [];
  if (targetSectionIndex >= 0 && targetSectionIndex < CANONICAL_RAW_SECTION_NAMES.length) {
    for (let s = nextSection; s < targetSectionIndex; s++) {
      if (headerRev <= 30 && s === 2) continue; // v26-v30 skips Fixed Shunt section cleanly
      lines.push(`0 / END OF ${CANONICAL_RAW_SECTION_NAMES[s]} DATA`);
    }
  }
  lines.push(recordText);
  const endLabel = CANONICAL_RAW_SECTION_NAMES[targetSectionIndex] ?? fallbackSectionName ?? "SECTION";
  lines.push(`0 / END OF ${endLabel} DATA`);
  return `${lines.join("\n")}\n`;
}

export function insertRawRecordInSection(
  sourceText: string,
  sectionName: string,
  sectionBeginPattern: RegExp,
  sectionEndPattern: RegExp,
  recordLine: string,
  isBusSection = false,
  canonicalSectionIndex?: number,
): string {
  const targetIndex = canonicalSectionIndex ?? (isBusSection ? 0 : undefined);
  const insertAt = findRawSectionInsertOffset(sourceText, sectionBeginPattern, sectionEndPattern, targetIndex);
  if (insertAt !== null) {
    return sourceText.slice(0, insertAt) + recordLine + "\n" + sourceText.slice(insertAt);
  }

  if (isBusSection) {
    const lines = sourceText.split(/\r?\n/);
    let offset = 0;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!;
      const trimmed = line.trim();
      if (
        idx > 0 &&
        /^0(?:\s|\/|$)/.test(trimmed) &&
        (/END OF BUS/i.test(trimmed) || (/BEGIN /i.test(trimmed) && !/BEGIN BUS/i.test(trimmed)) || trimmed === "0")
      ) {
        return sourceText.slice(0, offset) + recordLine + "\n" + sourceText.slice(offset);
      }
      offset += line.length + (sourceText[offset + line.length] === "\r" ? 2 : 1);
    }
  }

  // Pad bare `0 / END OF <SECTION> DATA` terminators in canonical order before Q (never emit `0 / BEGIN ...`)
  const qMatch = /\n[ \t]*Q[ \t]*(?:\/.*)?\r?\n?$/i.exec(sourceText);
  const block = buildCanonicalMissingSectionBlock(sourceText, targetIndex ?? 16, recordLine, sectionName);
  if (qMatch) {
    const head = sourceText.slice(0, qMatch.index + 1);
    return head + block + sourceText.slice(qMatch.index + 1);
  }
  const sep = sourceText.endsWith("\n") || sourceText.length === 0 ? "" : "\n";
  return sourceText + sep + block;
}
