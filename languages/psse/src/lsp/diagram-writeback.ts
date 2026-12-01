// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Surgical CST diagram property writeback and optimistic edit planners for PSS/E `.raw` and `.dyr` files.
 */

import { CstDocumentSession, CstTransaction, type CstTextEdit } from "@modelscript/dsl/unparser";
import { extractFieldsFromCstTokens, parsePsseCstDocument, type PsseCstDocument } from "../parser/cst-tokens.js";
import { isLikelyDyrContent } from "../parser/dyr-parser.js";
import { applyDyrCstParameterUpdates } from "../parser/dyr-serializer.js";
import { parseRaw } from "../parser/raw-parser.js";
import type { PsseCase, SourceSpan } from "../types.js";
import { createPsseCstSession, formatTransformerRecord, upsertLineTrailingCommentTag } from "./diagram-helpers.js";

/**
 * Surgically plans CST column-level edits for a single PSS/E `.raw` entity update onto `tx`
 * without re-serializing untouched columns, Rev 34/35 trailing fields, or user comments.
 */
export function planPsseWritebackIntoTransaction(
  tx: CstTransaction,
  cellId: string,
  changes: Record<string, unknown>,
  psseCase: PsseCase,
  cstDoc: PsseCstDocument,
): boolean {
  const sourceText = tx.session.text;
  const num = (v: unknown, fallback: number): number => {
    const parsed = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const posX = "x" in changes ? Math.round(num(changes["x"], 0)) : undefined;
  const posY = "y" in changes ? Math.round(num(changes["y"], 0)) : undefined;

  /** Finds the `@!` metadata header row column map for a single-line record (or specific header offset within a multi-line `@!` block). */
  const resolveAtBangCols = (row: number, multiLineIndex = 0): Map<string, number> => {
    const colMap = new Map<string, number>();
    const headerLines: string[] = [];
    for (let r = row - 1; r >= 0; r--) {
      const info = cstDoc.byRow.get(r);
      if (!info) continue;
      const t = info.line.trim();
      if (/^0(?:\s|\/|$)/.test(t) || /BEGIN /i.test(t)) break;
      if (t.startsWith("@!")) {
        if (/^@!\s*@/i.test(t)) continue; // Skip ModelScript annotations like @! @pos / @! @edge
        headerLines.unshift(t.slice(2));
      } else if (headerLines.length > 0 && !info.isCommentOrBlank) {
        // Reached data rows above the @! block only if we somehow crossed another block; stop once header block ends
        break;
      }
    }
    // For single-line records take the closest @! header; for multi-line transformers match block index if stacked
    const selected =
      headerLines.length === 0
        ? undefined
        : multiLineIndex > 0 && headerLines.length > multiLineIndex
          ? headerLines[multiLineIndex]
          : headerLines[headerLines.length - 1];
    if (selected) {
      const names = selected.split(",").map((s) => s.replace(/['"\s]/g, "").toUpperCase());
      names.forEach((n, idx) => {
        if (n) colMap.set(n, idx);
      });
    }
    return colMap;
  };

  /** Skips blank and comment/`@!` lines starting from `baseRow` to locate the Nth non-comment data row (0-based). */
  const findDataRow = (baseRow: number, dataLineIndex: number): number | null => {
    let seen = 0;
    for (let r = baseRow; r <= baseRow + 64; r++) {
      const cstLine = cstDoc.byRow.get(r);
      if (!cstLine) break;
      if (!cstLine.isCommentOrBlank) {
        if (seen === dataLineIndex) return r;
        seen++;
      }
    }
    return null;
  };

  const patchLineFields = (
    span: SourceSpan | undefined,
    dataLineIndex: number,
    colUpdates: Array<[number, string]>,
  ): boolean => {
    if (!span || span.startOffset === undefined || span.endOffset === undefined) return false;
    const baseRow = tx.session.offsetToPosition(span.startOffset).line;
    const targetRow = dataLineIndex === 0 ? baseRow : findDataRow(baseRow, dataLineIndex);
    if (targetRow === null) return false;
    const cstLine = cstDoc.byRow.get(targetRow);
    if (!cstLine) return false;
    const fields = extractFieldsFromCstTokens(cstLine.tokens, sourceText, "delimited");
    for (const [colIdx, val] of colUpdates) {
      const f = fields[colIdx];
      if (!f || f.tokenType === "empty") return false;
      tx.replaceRange(f.startOffset, f.endOffset, val);
    }
    return true;
  };

  const getRowFields = (span: SourceSpan, dataLineIndex = 0) => {
    const baseRow = tx.session.offsetToPosition(span.startOffset).line;
    const targetRow = dataLineIndex === 0 ? baseRow : findDataRow(baseRow, dataLineIndex);
    if (targetRow === null)
      return {
        row: baseRow,
        fields: [] as ReturnType<typeof extractFieldsFromCstTokens>,
        cols: new Map<string, number>(),
      };
    const cstLine = cstDoc.byRow.get(targetRow);
    const fields = cstLine ? extractFieldsFromCstTokens(cstLine.tokens, sourceText, "delimited") : [];
    const cols = resolveAtBangCols(targetRow, dataLineIndex);
    return { row: targetRow, fields, cols };
  };

  const applyFirstLineTags = (span: SourceSpan | undefined, orient?: number): void => {
    if (!span || span.startOffset === undefined || span.endOffset === undefined) return;
    let firstLineEnd = span.startOffset;
    while (firstLineEnd < span.endOffset && sourceText[firstLineEnd] !== "\n" && sourceText[firstLineEnd] !== "\r") {
      firstLineEnd++;
    }
    const hasPos = posX !== undefined && posY !== undefined;
    const hasOrient = orient !== undefined;
    if (!hasPos && !hasOrient) return;

    const posRegex = /@pos\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)/i;
    const orientRegex = /@orient\(\s*-?\d+(?:\.\d+)?\s*\)/i;

    if (hasPos && hasOrient) {
      const lineSlice = sourceText.slice(span.startOffset, firstLineEnd);
      const existingPos = posRegex.exec(lineSlice);
      const existingOrient = orientRegex.exec(lineSlice);
      const posTag = `@pos(${posX}, ${posY})`;
      const orientTag = `@orient(${orient})`;

      if (!existingPos && !existingOrient) {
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
        let trimEnd = firstLineEnd;
        while (trimEnd > span.startOffset && (sourceText[trimEnd - 1] === " " || sourceText[trimEnd - 1] === "\t")) {
          trimEnd--;
        }
        tx.replaceRange(trimEnd, firstLineEnd, hasSlash ? ` ${posTag} ${orientTag}` : ` / ${posTag} ${orientTag}`);
        return;
      }

      if (existingPos) {
        tx.replaceRange(
          span.startOffset + existingPos.index,
          span.startOffset + existingPos.index + existingPos[0].length,
          posTag,
        );
      }
      if (existingOrient) {
        tx.replaceRange(
          span.startOffset + existingOrient.index,
          span.startOffset + existingOrient.index + existingOrient[0].length,
          orientTag,
        );
      }
      if (!existingPos || !existingOrient) {
        const missingTag = !existingPos ? posTag : orientTag;
        let trimEnd = firstLineEnd;
        while (trimEnd > span.startOffset && (sourceText[trimEnd - 1] === " " || sourceText[trimEnd - 1] === "\t")) {
          trimEnd--;
        }
        tx.replaceRange(trimEnd, firstLineEnd, ` ${missingTag}`);
      }
      return;
    }

    if (hasPos) {
      upsertLineTrailingCommentTag(tx, span.startOffset, firstLineEnd, posRegex, `@pos(${posX}, ${posY})`);
    }
    if (hasOrient) {
      upsertLineTrailingCommentTag(tx, span.startOffset, firstLineEnd, orientRegex, `@orient(${orient})`);
    }
  };

  if (cellId.startsWith("bus_")) {
    const busId = parseInt(cellId.slice(4), 10);
    const bus = psseCase.buses.get(busId);
    if (!bus?.span) return false;
    const { fields, cols: colMap } = getRowFields(bus.span, 0);
    const hasInlineGlBl =
      psseCase.header.rev <= 30 && fields.length >= 10 && fields.length <= 11 && !colMap.has("NVHI");
    const col = (name: string, fallback: number) => colMap.get(name) ?? fallback;
    const cols: Array<[number, string]> = [];
    if (typeof changes["name"] === "string") cols.push([col("NAME", 1), `'${changes["name"].padEnd(12)}'`]);
    if ("baseKv" in changes) cols.push([col("BASKV", col("BASEKV", 2)), num(changes["baseKv"], bus.baseKv).toFixed(3)]);
    if ("ide" in changes) cols.push([col("IDE", 3), String(Math.round(num(changes["ide"], bus.ide)))]);
    if ("vm" in changes) cols.push([col("VM", hasInlineGlBl ? 8 : 7), num(changes["vm"], bus.vm).toFixed(4)]);
    if ("va" in changes) cols.push([col("VA", hasInlineGlBl ? 9 : 8), num(changes["va"], bus.va).toFixed(4)]);
    const orient = "orientation" in changes ? (Math.round(num(changes["orientation"], 0)) === 90 ? 90 : 0) : undefined;
    if (cols.length > 0 && !patchLineFields(bus.span, 0, cols)) return false;
    applyFirstLineTags(bus.span, orient);
    return cols.length > 0 || orient !== undefined || (posX !== undefined && posY !== undefined);
  }

  if (cellId.startsWith("gen_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    const gen = psseCase.generators.find((g) => g.i === busId && (!ckt || g.id.trim() === ckt));
    if (!gen?.span) return false;
    const { fields, cols: colMap } = getRowFields(gen.span, 0);
    const off = colMap.has("NREG") || (psseCase.header.rev >= 35 && fields.length >= 20) ? 1 : 0;
    const col = (name: string, fallback: number) => colMap.get(name) ?? fallback;
    const cols: Array<[number, string]> = [];
    if ("pg" in changes) cols.push([col("PG", 2), num(changes["pg"], gen.pg).toFixed(3)]);
    if ("qg" in changes) cols.push([col("QG", 3), num(changes["qg"], gen.qg).toFixed(3)]);
    if ("qt" in changes) cols.push([col("QT", 4), num(changes["qt"], gen.qt).toFixed(3)]);
    if ("qb" in changes) cols.push([col("QB", 5), num(changes["qb"], gen.qb).toFixed(3)]);
    if ("vs" in changes) cols.push([col("VS", 6), num(changes["vs"], gen.vs).toFixed(4)]);
    if ("mbase" in changes) cols.push([col("MBASE", 8 + off), num(changes["mbase"], gen.mbase).toFixed(2)]);
    const stVal = changes["stat"] ?? changes["status"] ?? changes["st"];
    if (stVal !== undefined) cols.push([col("STAT", 14 + off), String(Math.round(num(stVal, gen.stat)))]);
    if (cols.length > 0 && !patchLineFields(gen.span, 0, cols)) return false;
    applyFirstLineTags(gen.span);
    return cols.length > 0 || (posX !== undefined && posY !== undefined);
  }

  if (cellId.startsWith("load_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    const load = psseCase.loads.find((l) => l.i === busId && (!ckt || l.id.trim() === ckt));
    if (!load?.span) return false;
    const { cols: colMap } = getRowFields(load.span, 0);
    const col = (name: string, fallback: number) => colMap.get(name) ?? fallback;
    const cols: Array<[number, string]> = [];
    const stVal = changes["status"] ?? changes["stat"] ?? changes["st"];
    if (stVal !== undefined) cols.push([col("STATUS", col("STAT", 2)), String(Math.round(num(stVal, load.status)))]);
    if ("pl" in changes) cols.push([col("PL", 5), num(changes["pl"], load.pl).toFixed(3)]);
    if ("ql" in changes) cols.push([col("QL", 6), num(changes["ql"], load.ql).toFixed(3)]);
    if ("ip" in changes) cols.push([col("IP", 7), num(changes["ip"], load.ip).toFixed(3)]);
    if ("iq" in changes) cols.push([col("IQ", 8), num(changes["iq"], load.iq).toFixed(3)]);
    if ("yp" in changes) cols.push([col("YP", 9), num(changes["yp"], load.yp).toFixed(3)]);
    if ("yq" in changes) cols.push([col("YQ", 10), num(changes["yq"], load.yq).toFixed(3)]);
    if (cols.length > 0 && !patchLineFields(load.span, 0, cols)) return false;
    applyFirstLineTags(load.span);
    return cols.length > 0 || (posX !== undefined && posY !== undefined);
  }

  if (cellId.startsWith("shunt_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    const shunt = psseCase.fixedShunts.find((s) => s.i === busId && (!ckt || s.id.trim() === ckt));
    if (!shunt?.span) return false;
    const { cols: colMap } = getRowFields(shunt.span, 0);
    const col = (name: string, fallback: number) => colMap.get(name) ?? fallback;
    const cols: Array<[number, string]> = [];
    const stVal = changes["status"] ?? changes["stat"] ?? changes["st"];
    if (stVal !== undefined) cols.push([col("STATUS", col("STAT", 2)), String(Math.round(num(stVal, shunt.status)))]);
    if ("gl" in changes) cols.push([col("GL", 3), num(changes["gl"], shunt.gl).toFixed(3)]);
    if ("bl" in changes || "bMvar" in changes) {
      cols.push([col("BL", 4), num(changes["bl"] ?? changes["bMvar"], shunt.bl).toFixed(3)]);
    }
    if (cols.length > 0 && !patchLineFields(shunt.span, 0, cols)) return false;
    applyFirstLineTags(shunt.span);
    return cols.length > 0 || (posX !== undefined && posY !== undefined);
  }

  if (cellId.startsWith("swshunt_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const sw = psseCase.switchedShunts.find((s) => s.i === busId);
    if (!sw?.span) return false;
    const { cols: colMap } = getRowFields(sw.span, 0);
    const col = (name: string, fallback: number) => colMap.get(name) ?? fallback;
    const cols: Array<[number, string]> = [];
    const stVal = changes["stat"] ?? changes["status"] ?? changes["st"];
    if (stVal !== undefined) cols.push([col("STAT", col("STATUS", 3)), String(Math.round(num(stVal, sw.stat)))]);
    if ("vswhi" in changes) cols.push([col("VSWHI", 4), num(changes["vswhi"], sw.vswhi).toFixed(4)]);
    if ("vswlo" in changes) cols.push([col("VSWLO", 5), num(changes["vswlo"], sw.vswlo).toFixed(4)]);
    if ("binit" in changes || "bMvar" in changes) {
      cols.push([col("BINIT", 9), num(changes["binit"] ?? changes["bMvar"], sw.binit).toFixed(3)]);
    }
    if (cols.length > 0 && !patchLineFields(sw.span, 0, cols)) return false;
    applyFirstLineTags(sw.span);
    return cols.length > 0 || (posX !== undefined && posY !== undefined);
  }

  if (cellId.startsWith("line_") || cellId.startsWith("branch_")) {
    const parts = cellId.split("_");
    const iBus = Math.abs(parseInt(parts[1] ?? "0", 10));
    const jBus = Math.abs(parseInt(parts[2] ?? "0", 10));
    const ckt = parts[3]?.trim();
    const br = psseCase.branches.find((b) => b.i === iBus && Math.abs(b.j) === jBus && (!ckt || b.ckt.trim() === ckt));
    if (!br?.span) return false;
    const { fields, cols: colMap } = getRowFields(br.span, 0);
    const isFullV35 = colMap.has("NAME") || colMap.has("RATE4") || (psseCase.header.rev >= 35 && fields.length >= 26);
    const rateOff = colMap.has("NAME") || isFullV35 ? 1 : 0;
    const off = colMap.has("RATE4") || isFullV35 ? 10 : 0;
    const col = (name: string, fallback: number) => colMap.get(name) ?? fallback;

    const cols: Array<[number, string]> = [];
    if ("r" in changes) cols.push([col("R", 3), num(changes["r"], br.r).toFixed(5)]);
    if ("x" in changes) cols.push([col("X", 4), num(changes["x"], br.x).toFixed(5)]);
    if ("b" in changes) cols.push([col("B", 5), num(changes["b"], br.b).toFixed(5)]);
    if (typeof changes["name"] === "string" && (colMap.has("NAME") || isFullV35)) {
      const nameCol = colMap.get("NAME") ?? 6;
      if (fields[nameCol]?.tokenType === "QuotedString") {
        cols.push([nameCol, `'${changes["name"].trim()}'`]);
      }
    }
    if ("rateA" in changes)
      cols.push([col("RATE1", col("RATEA", 6 + rateOff)), num(changes["rateA"], br.rateA).toFixed(2)]);
    if ("rateB" in changes)
      cols.push([col("RATE2", col("RATEB", 7 + rateOff)), num(changes["rateB"], br.rateB).toFixed(2)]);
    if ("rateC" in changes)
      cols.push([col("RATE3", col("RATEC", 8 + rateOff)), num(changes["rateC"], br.rateC).toFixed(2)]);
    const stVal = changes["st"] ?? changes["status"] ?? changes["stat"];
    if (stVal !== undefined) cols.push([col("STAT", col("ST", 13 + off)), String(Math.round(num(stVal, br.st)))]);
    if (cols.length > 0 && !patchLineFields(br.span, 0, cols)) return false;
    applyFirstLineTags(br.span);
    return cols.length > 0 || (posX !== undefined && posY !== undefined);
  }

  if (cellId.startsWith("xfmr_")) {
    const isW3Leg = cellId.endsWith("_w3");
    const normId = isW3Leg ? cellId.slice(0, -3) : cellId;
    const parts = normId.split("_");
    const iBus = parseInt(parts[1] ?? "0", 10);
    const jBus = parseInt(parts[2] ?? "0", 10);
    const ckt = parts[3]?.trim();
    const xf = psseCase.transformers.find(
      (x) => (isW3Leg ? x.i === iBus && x.k === jBus : x.i === iBus && x.j === jBus) && (!ckt || x.ckt.trim() === ckt),
    );
    if (!xf?.span) return false;
    const { fields: fields0, cols: cols0 } = getRowFields(xf.span, 0);
    const { fields: fields2, cols: cols2 } = getRowFields(xf.span, 2);
    const hasCzCol =
      cols0.has("CZ") ||
      fields0[10]?.tokenType === "QuotedString" ||
      (fields0[9]?.tokenType !== "QuotedString" && fields0.length >= 12);
    const nameCol = cols0.get("NAME") ?? (hasCzCol ? 10 : 9);
    const statCol = cols0.get("STAT") ?? (hasCzCol ? 11 : 10);
    const l3Off = cols2.has("RATE4") || (psseCase.header.rev >= 35 && fields2.length >= 23) ? 9 : 0;

    const line0Cols: Array<[number, string]> = [];
    const line1Cols: Array<[number, string]> = [];
    const line2Cols: Array<[number, string]> = [];
    const line3Cols: Array<[number, string]> = [];
    const line4Cols: Array<[number, string]> = [];
    if (typeof changes["name"] === "string") line0Cols.push([nameCol, `'${changes["name"].padEnd(12)}'`]);
    const stVal = changes["stat"] ?? changes["status"] ?? changes["st"];
    if (stVal !== undefined) line0Cols.push([statCol, String(Math.round(num(stVal, xf.stat)))]);
    if ("r12" in changes) line1Cols.push([0, num(changes["r12"], xf.r12).toFixed(5)]);
    if ("x12" in changes) line1Cols.push([1, num(changes["x12"], xf.x12).toFixed(5)]);
    if ("sbase12" in changes) line1Cols.push([2, num(changes["sbase12"], xf.sbase12).toFixed(2)]);
    if (xf.k !== 0) {
      if ("r23" in changes) line1Cols.push([3, num(changes["r23"], xf.r23 ?? 0).toFixed(5)]);
      if ("x23" in changes) line1Cols.push([4, num(changes["x23"], xf.x23 ?? 0.0001).toFixed(5)]);
      if ("sbase23" in changes) line1Cols.push([5, num(changes["sbase23"], xf.sbase23 ?? xf.sbase12).toFixed(2)]);
      if ("r31" in changes) line1Cols.push([6, num(changes["r31"], xf.r31 ?? 0).toFixed(5)]);
      if ("x31" in changes) line1Cols.push([7, num(changes["x31"], xf.x31 ?? 0.0001).toFixed(5)]);
      if ("sbase31" in changes) line1Cols.push([8, num(changes["sbase31"], xf.sbase31 ?? xf.sbase12).toFixed(2)]);
    }
    if ("windv1" in changes) line2Cols.push([cols2.get("WINDV1") ?? 0, num(changes["windv1"], xf.windv1).toFixed(5)]);
    if ("ang1" in changes) line2Cols.push([cols2.get("ANG1") ?? 2, num(changes["ang1"], xf.ang1).toFixed(3)]);
    if ("rata1" in changes)
      line2Cols.push([cols2.get("RATE1") ?? cols2.get("RATA1") ?? 3, num(changes["rata1"], xf.rata1).toFixed(2)]);
    if ("cod1" in changes)
      line2Cols.push([cols2.get("COD1") ?? 6 + l3Off, String(Math.round(num(changes["cod1"], xf.cod1)))]);
    if ("windv2" in changes) line3Cols.push([0, num(changes["windv2"], xf.windv2).toFixed(5)]);
    if (xf.k !== 0) {
      if ("windv3" in changes) line4Cols.push([0, num(changes["windv3"], xf.windv3 ?? 1).toFixed(5)]);
      if ("ang3" in changes) line4Cols.push([2, num(changes["ang3"], 0).toFixed(3)]);
    }

    if (line0Cols.length > 0 && !patchLineFields(xf.span, 0, line0Cols)) return false;
    if (line1Cols.length > 0 && !patchLineFields(xf.span, 1, line1Cols)) return false;
    if (line2Cols.length > 0 && !patchLineFields(xf.span, 2, line2Cols)) return false;
    if (line3Cols.length > 0 && !patchLineFields(xf.span, 3, line3Cols)) return false;
    if (line4Cols.length > 0 && !patchLineFields(xf.span, 4, line4Cols)) return false;
    applyFirstLineTags(xf.span);
    return (
      line0Cols.length > 0 ||
      line1Cols.length > 0 ||
      line2Cols.length > 0 ||
      line3Cols.length > 0 ||
      line4Cols.length > 0 ||
      (posX !== undefined && posY !== undefined)
    );
  }

  if (cellId.startsWith("hvdc_")) {
    const rest = cellId.replace(/^hvdc_(?:rec_|inv_)?/, "");
    const parts = rest.split("_");
    const iBus = parseInt(parts[0] ?? "0", 10);
    const jBus = parseInt(parts[1] ?? "0", 10);
    const dcName = parts.slice(2).join("_");
    const dc = psseCase.twoTerminalDc.find(
      (d) => (dcName && (d.name === dcName || String(d.i ?? "") === dcName)) || (d.ipr === iBus && d.ipi === jBus),
    );
    if (!dc?.span) return false;
    const line0Cols: Array<[number, string]> = [];
    const mdcVal = changes["mdc"] ?? changes["stat"] ?? changes["status"];
    if (mdcVal !== undefined) line0Cols.push([1, String(Math.round(num(mdcVal, dc.mdc)))]);
    if ("rdc" in changes) line0Cols.push([2, num(changes["rdc"], dc.rdc).toFixed(4)]);
    if ("setvl" in changes) line0Cols.push([3, num(changes["setvl"], dc.setvl).toFixed(2)]);
    if ("vschd" in changes) line0Cols.push([4, num(changes["vschd"], dc.vschd).toFixed(2)]);
    if (line0Cols.length > 0 && !patchLineFields(dc.span, 0, line0Cols)) return false;
    return line0Cols.length > 0;
  }

  if (cellId.startsWith("vscdc_")) {
    const rest = cellId.replace(/^vscdc_(?:rec_|inv_)?/, "");
    const parts = rest.split("_");
    const iBus = parseInt(parts[0] ?? "0", 10);
    const jBus = parseInt(parts[1] ?? "0", 10);
    const dcName = parts.slice(2).join("_");
    const vsc = psseCase.vscDc.find((d) => (dcName && d.name === dcName) || (d.ibus1 === iBus && d.ibus2 === jBus));
    if (!vsc?.span) return false;
    const line0Cols: Array<[number, string]> = [];
    const mdcVal = changes["mdc"] ?? changes["stat"] ?? changes["status"];
    if (mdcVal !== undefined) line0Cols.push([1, String(Math.round(num(mdcVal, vsc.mdc)))]);
    if ("rdc" in changes) line0Cols.push([2, num(changes["rdc"], vsc.rdc).toFixed(4)]);
    if (line0Cols.length > 0 && !patchLineFields(vsc.span, 0, line0Cols)) return false;
    return line0Cols.length > 0;
  }

  return false;
}

/**
 * Applies bi-directional SLD diagram property writeback onto a PSS/E `.raw` or `.dyr` source text.
 */
export function applyPsseDiagramWriteback(
  sourceText: string,
  cellId: string,
  changes: Record<string, unknown>,
): string {
  if (cellId.startsWith("dyr_") || isLikelyDyrContent(sourceText)) {
    const parts = cellId.split("_");
    const busNumber = parts.length >= 2 && /^-?\d+$/.test(parts[1] ?? "") ? Number.parseInt(parts[1]!, 10) : undefined;
    let id = parts.length >= 4 ? parts[2] : undefined;
    let model = parts.length >= 4 ? parts.slice(3).join("_") : parts.length === 3 ? parts[2] : undefined;
    if (cellId.startsWith("gen_") && parts.length >= 4) {
      model = parts[2];
      id = parts.slice(3).join("_");
    } else if (cellId.startsWith("gen_") && parts.length === 3) {
      id = parts[2];
      model = undefined;
    }
    const updates: Record<string, number | string> = {};
    for (const [k, v] of Object.entries(changes)) {
      if (typeof v === "number" || typeof v === "string") updates[k] = v;
    }
    return applyDyrCstParameterUpdates(sourceText, { busNumber, id, model }, updates);
  }

  // Fast surgical CST column-level writeback (preserves untouched columns, Rev 34/35 fields, and comments)
  const session = createPsseCstSession(sourceText);
  try {
    const cstDoc = parsePsseCstDocument(sourceText, session.tree);
    const psseCase = parseRaw(sourceText, cstDoc);
    const tx = new CstTransaction(session);
    if (planPsseWritebackIntoTransaction(tx, cellId, changes, psseCase, cstDoc)) {
      return tx.commit().applyToString(sourceText);
    }
  } catch {
    // Fall back to whole-record serialization below if the line was truncated/malformed
  } finally {
    session.dispose();
  }

  const psseCase = parseRaw(sourceText);
  const num = (v: unknown, fallback: number): number => {
    const parsed = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const posOnly = "x" in changes && "y" in changes && Object.keys(changes).every((k) => k === "x" || k === "y");
  const posX = "x" in changes ? Math.round(num(changes["x"], 0)) : undefined;
  const posY = "y" in changes ? Math.round(num(changes["y"], 0)) : undefined;

  const upsertPosComment = (lineText: string, x: number, y: number): string => {
    const tag = `@pos(${x}, ${y})`;
    if (/@pos\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)/i.test(lineText)) {
      return lineText.replace(/@pos\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)/i, tag);
    }
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < lineText.length; i++) {
      const ch = lineText[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === "/" && !inSingle && !inDouble) {
        return `${lineText.trimEnd()} ${tag}`;
      }
    }
    return `${lineText.trimEnd()} / ${tag}`;
  };

  let targetSpan: SourceSpan | undefined;
  let formattedLine: string | undefined;

  if (cellId.startsWith("bus_")) {
    const busId = parseInt(cellId.slice(4), 10);
    const bus = psseCase.buses.get(busId);
    if (bus) {
      if ("vm" in changes) bus.vm = num(changes["vm"], bus.vm);
      if ("va" in changes) bus.va = num(changes["va"], bus.va);
      if ("baseKv" in changes) bus.baseKv = num(changes["baseKv"], bus.baseKv);
      if ("ide" in changes) bus.ide = Math.round(num(changes["ide"], bus.ide)) as 1 | 2 | 3 | 4;
      if (typeof changes["name"] === "string") bus.name = changes["name"];
      if (bus.span && bus.span.startOffset !== undefined && bus.span.endOffset !== undefined) {
        targetSpan = bus.span;
        formattedLine = `${bus.i}, '${bus.name.padEnd(12)}', ${bus.baseKv.toFixed(3)}, ${bus.ide}, ${bus.area}, ${bus.zone}, ${bus.owner}, ${bus.vm.toFixed(4)}, ${bus.va.toFixed(4)}${bus.nvhi !== undefined ? `, ${bus.nvhi.toFixed(4)}, ${bus.nvlo?.toFixed(4)}, ${bus.evhi?.toFixed(4)}, ${bus.evlo?.toFixed(4)}` : ""}`;
        if ("orientation" in changes) {
          const orient = Math.round(num(changes["orientation"], 0)) === 90 ? 90 : 0;
          formattedLine += ` / @orient(${orient})`;
        }
      }
    }
  } else if (cellId.startsWith("gen_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    const gen = psseCase.generators.find((g) => g.i === busId && (!ckt || g.id.trim() === ckt));
    if (gen) {
      if ("pg" in changes) gen.pg = num(changes["pg"], gen.pg);
      if ("qg" in changes) gen.qg = num(changes["qg"], gen.qg);
      if ("vs" in changes) gen.vs = num(changes["vs"], gen.vs);
      if ("qt" in changes) gen.qt = num(changes["qt"], gen.qt);
      if ("qb" in changes) gen.qb = num(changes["qb"], gen.qb);
      if ("mbase" in changes) gen.mbase = num(changes["mbase"], gen.mbase);
      const stVal = changes["stat"] ?? changes["status"] ?? changes["st"];
      if (stVal !== undefined) gen.stat = Math.round(num(stVal, gen.stat)) as 0 | 1;
      if (gen.span && gen.span.startOffset !== undefined && gen.span.endOffset !== undefined) {
        targetSpan = gen.span;
        formattedLine = `${gen.i}, '${gen.id}', ${gen.pg.toFixed(3)}, ${gen.qg.toFixed(3)}, ${gen.qt.toFixed(3)}, ${gen.qb.toFixed(3)}, ${gen.vs.toFixed(4)}, ${gen.ireg}, ${gen.mbase.toFixed(2)}, ${gen.zr.toFixed(5)}, ${gen.zx.toFixed(5)}, ${gen.rt.toFixed(5)}, ${gen.xt.toFixed(5)}, ${gen.gtap.toFixed(4)}, ${gen.stat}, ${gen.rmpct.toFixed(1)}, ${gen.pt.toFixed(3)}, ${gen.pb.toFixed(3)}`;
      }
    }
  } else if (cellId.startsWith("load_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    const load = psseCase.loads.find((l) => l.i === busId && (!ckt || l.id.trim() === ckt));
    if (load) {
      if ("pl" in changes) load.pl = num(changes["pl"], load.pl);
      if ("ql" in changes) load.ql = num(changes["ql"], load.ql);
      if ("ip" in changes) load.ip = num(changes["ip"], load.ip);
      if ("iq" in changes) load.iq = num(changes["iq"], load.iq);
      if ("yp" in changes) load.yp = num(changes["yp"], load.yp);
      if ("yq" in changes) load.yq = num(changes["yq"], load.yq);
      const stVal = changes["status"] ?? changes["stat"] ?? changes["st"];
      if (stVal !== undefined) load.status = Math.round(num(stVal, load.status)) as 0 | 1;
      if (load.span && load.span.startOffset !== undefined && load.span.endOffset !== undefined) {
        targetSpan = load.span;
        formattedLine = `${load.i}, '${load.id}', ${load.status}, ${load.area}, ${load.zone}, ${load.pl.toFixed(3)}, ${load.ql.toFixed(3)}, ${load.ip.toFixed(3)}, ${load.iq.toFixed(3)}, ${load.yp.toFixed(3)}, ${load.yq.toFixed(3)}, ${load.owner}, ${load.scale}, ${load.intrct}`;
      }
    }
  } else if (cellId.startsWith("shunt_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const ckt = parts[2]?.trim();
    const shunt = psseCase.fixedShunts.find((s) => s.i === busId && (!ckt || s.id.trim() === ckt));
    if (shunt) {
      if ("gl" in changes) shunt.gl = num(changes["gl"], shunt.gl);
      if ("bl" in changes) shunt.bl = num(changes["bl"], shunt.bl);
      if ("bMvar" in changes) shunt.bl = num(changes["bMvar"], shunt.bl);
      const stVal = changes["status"] ?? changes["stat"] ?? changes["st"];
      if (stVal !== undefined) shunt.status = Math.round(num(stVal, shunt.status)) as 0 | 1;
      if (shunt.span && shunt.span.startOffset !== undefined && shunt.span.endOffset !== undefined) {
        targetSpan = shunt.span;
        formattedLine = `${shunt.i}, '${shunt.id}', ${shunt.status}, ${shunt.gl.toFixed(3)}, ${shunt.bl.toFixed(3)}`;
      }
    }
  } else if (cellId.startsWith("swshunt_")) {
    const parts = cellId.split("_");
    const busId = parseInt(parts[1] ?? "0", 10);
    const sw = psseCase.switchedShunts.find((s) => s.i === busId);
    if (sw) {
      if ("binit" in changes) sw.binit = num(changes["binit"], sw.binit);
      if ("bMvar" in changes) sw.binit = num(changes["bMvar"], sw.binit);
      if ("vswhi" in changes) sw.vswhi = num(changes["vswhi"], sw.vswhi);
      if ("vswlo" in changes) sw.vswlo = num(changes["vswlo"], sw.vswlo);
      const stVal = changes["stat"] ?? changes["status"] ?? changes["st"];
      if (stVal !== undefined) sw.stat = Math.round(num(stVal, sw.stat)) as 0 | 1;
      if (sw.span && sw.span.startOffset !== undefined && sw.span.endOffset !== undefined) {
        targetSpan = sw.span;
        formattedLine = `${sw.i}, ${sw.modsw}, ${sw.adjm}, ${sw.stat}, ${sw.vswhi.toFixed(4)}, ${sw.vswlo.toFixed(4)}, ${sw.swrem}, ${sw.rmpct.toFixed(1)}, '${sw.rmidnt}', ${sw.binit.toFixed(3)}, ${sw.n1}, ${sw.b1.toFixed(3)}`;
      }
    }
  } else if (cellId.startsWith("line_") || cellId.startsWith("branch_")) {
    const parts = cellId.split("_");
    const iBus = Math.abs(parseInt(parts[1] ?? "0", 10));
    const jBus = Math.abs(parseInt(parts[2] ?? "0", 10));
    const ckt = parts[3]?.trim();
    const br = psseCase.branches.find((b) => b.i === iBus && Math.abs(b.j) === jBus && (!ckt || b.ckt.trim() === ckt));
    if (br) {
      if ("r" in changes) br.r = num(changes["r"], br.r);
      if ("x" in changes) br.x = num(changes["x"], br.x);
      if ("b" in changes) br.b = num(changes["b"], br.b);
      if ("rateA" in changes) br.rateA = num(changes["rateA"], br.rateA);
      if ("rateB" in changes) br.rateB = num(changes["rateB"], br.rateB);
      if ("rateC" in changes) br.rateC = num(changes["rateC"], br.rateC);
      const stVal = changes["st"] ?? changes["status"] ?? changes["stat"];
      if (stVal !== undefined) br.st = Math.round(num(stVal, br.st)) as 0 | 1;
      if (br.span && br.span.startOffset !== undefined && br.span.endOffset !== undefined) {
        targetSpan = br.span;
        formattedLine = `${br.i}, ${br.j}, '${br.ckt}', ${br.r.toFixed(5)}, ${br.x.toFixed(5)}, ${br.b.toFixed(5)}, ${br.rateA.toFixed(2)}, ${br.rateB.toFixed(2)}, ${br.rateC.toFixed(2)}, ${br.gi.toFixed(5)}, ${br.bi.toFixed(5)}, ${br.gj.toFixed(5)}, ${br.bj.toFixed(5)}, ${br.st}, ${br.met}, ${br.len.toFixed(2)}`;
      }
    }
  } else if (cellId.startsWith("xfmr_") && !cellId.endsWith("_w3")) {
    const parts = cellId.split("_");
    const iBus = parseInt(parts[1] ?? "0", 10);
    const jBus = parseInt(parts[2] ?? "0", 10);
    const ckt = parts[3]?.trim();
    const xf = psseCase.transformers.find((x) => x.i === iBus && x.j === jBus && (!ckt || x.ckt.trim() === ckt));
    if (xf) {
      if ("r12" in changes) xf.r12 = num(changes["r12"], xf.r12);
      if ("x12" in changes) xf.x12 = num(changes["x12"], xf.x12);
      if ("sbase12" in changes) xf.sbase12 = num(changes["sbase12"], xf.sbase12);
      if ("windv1" in changes) xf.windv1 = num(changes["windv1"], xf.windv1);
      if ("windv2" in changes) xf.windv2 = num(changes["windv2"], xf.windv2);
      if ("ang1" in changes) xf.ang1 = num(changes["ang1"], xf.ang1);
      if ("rata1" in changes) xf.rata1 = num(changes["rata1"], xf.rata1);
      const stVal = changes["stat"] ?? changes["status"] ?? changes["st"];
      if (stVal !== undefined) xf.stat = Math.round(num(stVal, xf.stat)) as 0 | 1;
      if (xf.span && xf.span.startOffset !== undefined && xf.span.endOffset !== undefined) {
        targetSpan = xf.span;
        formattedLine = formatTransformerRecord(xf);
      }
    }
  }

  const upsertOrientComment = (lineText: string, orient: number): string => {
    const tag = `@orient(${orient})`;
    if (/@orient\(\s*-?\d+(?:\.\d+)?\s*\)/i.test(lineText)) {
      return lineText.replace(/@orient\(\s*-?\d+(?:\.\d+)?\s*\)/i, tag);
    }
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < lineText.length; i++) {
      const ch = lineText[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === "/" && !inSingle && !inDouble) {
        return `${lineText.trimEnd()} ${tag}`;
      }
    }
    return `${lineText.trimEnd()} / ${tag}`;
  };

  if (
    targetSpan &&
    targetSpan.startOffset !== undefined &&
    targetSpan.endOffset !== undefined &&
    formattedLine !== undefined
  ) {
    const origLine = sourceText.slice(targetSpan.startOffset, targetSpan.endOffset);
    let nextLine: string;
    if (posOnly && posX !== undefined && posY !== undefined) {
      nextLine = upsertPosComment(origLine, posX, posY);
    } else {
      nextLine = formattedLine;
      if (posX !== undefined && posY !== undefined) {
        nextLine = upsertPosComment(nextLine, posX, posY);
      } else {
        const existingPos = /@pos\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/i.exec(origLine);
        if (existingPos) {
          nextLine = upsertPosComment(nextLine, Math.round(Number(existingPos[1])), Math.round(Number(existingPos[2])));
        }
      }
      if (!/@orient\(\s*-?\d+(?:\.\d+)?\s*\)/i.test(nextLine)) {
        const existingOrient = /@orient\(\s*(-?\d+(?:\.\d+)?)\s*\)/i.exec(origLine);
        if (existingOrient) {
          const deg = ((Math.round(Number(existingOrient[1])) % 360) + 360) % 360;
          nextLine = upsertOrientComment(nextLine, deg === 90 || deg === 270 ? 90 : 0);
        }
      }
    }
    return sourceText.slice(0, targetSpan.startOffset) + nextLine + sourceText.slice(targetSpan.endOffset);
  }

  return sourceText;
}

/**
 * Pure CST transaction planner for optimistic PSS/E `.raw` diagram edits (`move`, `resize`, `rotate`,
 * `toggleDisable`, `updateProperty`, `updateParameter`, `updateName`, `moveEdge`).
 * Returns surgical `CstTextEdit[]` directly from a live {@link CstDocumentSession} with zero whole-file diffing.
 */
export function planPsseOptimisticEditsOnSession(
  session: CstDocumentSession,
  batchedChanges: ReadonlyMap<string, Record<string, unknown>>,
  edgeUpdates: ReadonlyArray<{ key: string; ptsStr: string }>,
): CstTextEdit[] | null {
  const sourceText = session.text;
  if (isLikelyDyrContent(sourceText)) return null;
  const cstDoc = parsePsseCstDocument(sourceText, session.tree);
  const psseCase = parseRaw(sourceText, cstDoc);
  const tx = new CstTransaction(session);

  for (const [cellId, changes] of batchedChanges) {
    if (!planPsseWritebackIntoTransaction(tx, cellId, changes, psseCase, cstDoc)) {
      return null;
    }
  }

  for (const { key, ptsStr } of edgeUpdates) {
    if (!ptsStr) continue;
    const lineText = `@! @edge ${key} vertices=${ptsStr}`;
    let replaced = false;
    for (const cstLine of cstDoc.lines) {
      const trimmed = cstLine.line.trim();
      if (trimmed.startsWith("@!") && trimmed.includes("@edge")) {
        const toks = trimmed.split(/\s+/);
        if (toks[1]?.toLowerCase() === "@edge" && toks[2] === key) {
          tx.replaceRange(cstLine.startOffset, cstLine.endOffset, lineText);
          replaced = true;
          break;
        }
      }
    }
    if (!replaced) {
      const sep = sourceText.endsWith("\n") || sourceText.length === 0 ? "" : "\n";
      tx.insertAt(sourceText.length, `${sep}${lineText}\n`);
    }
  }

  return tx.commit().edits;
}
