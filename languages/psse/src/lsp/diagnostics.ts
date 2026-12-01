// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostics and syntax/semantic validation for PSS/E `.raw`, `.dyr`, `.seq`, `.con`, `.mon`, `.sub`, `.sav`, and `.out` files.
 */

import { PsseErrorCode } from "../errors.js";
import { lintPsse } from "../lints/index.js";
import { lintPsseSoa } from "../lints/soa.js";
import { parseCon, parseMon, parseSub } from "../parser/con-parser.js";
import { extractFieldsFromCstTokens, isPsseSectionTerminator, type PsseCstDocument } from "../parser/cst-tokens.js";
import { DYR_MODEL_SCHEMAS, isLikelyDyrContent, parseDyr } from "../parser/dyr-parser.js";
import { parseRawToSoa } from "../parser/raw-soa.js";
import { inspectPsseSavBuffer, isPsseSavBuffer, parsePsseOut } from "../parser/sav-parser.js";
import { parseSeq } from "../parser/seq-parser.js";
import {
  buildLineStartOffsetsFast,
  countLinesFast,
  cstLineLength,
  findSeqRecordRange,
  getCachedCstDoc,
  getCachedRawParse,
  getLineLengthFromOffsets,
  spanToRange,
  toLatin1Bytes,
} from "./cache-and-utils.js";
import type { LspDiagnostic } from "./types.js";

const NUMERIC_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][-+]?\d+)?$/;

interface RawSyntaxNode {
  hasError?: boolean;
  type?: string;
  isMissing?: boolean;
  text?: string;
  startPosition?: { row: number; column: number };
  endPosition?: { row: number; column: number };
  children?: RawSyntaxNode[];
}

function collectRawSyntaxErrors(content: string, cstDoc: PsseCstDocument, precomputedTree?: unknown): LspDiagnostic[] {
  const syntaxDiags: LspDiagnostic[] = [];
  const root = (precomputedTree as { rootNode?: RawSyntaxNode } | null | undefined)?.rootNode;
  if (root?.hasError) {
    const stack: (RawSyntaxNode | undefined)[] = [root];
    let guard = 0;
    while (stack.length > 0 && guard++ < 4096) {
      const node = stack.pop();
      if (!node) continue;
      if (node.type === "ERROR" || node.isMissing) {
        const sp = node.startPosition ?? { row: 0, column: 0 };
        const ep = node.endPosition ?? { row: sp.row, column: sp.column + 1 };
        syntaxDiags.push({
          range: {
            start: { line: sp.row, character: sp.column },
            end: { line: ep.row, character: Math.max(sp.column + 1, ep.column) },
          },
          severity: 1,
          code: PsseErrorCode.RAW_SYNTAX_ERROR.code,
          source: "modelscript-psse",
          message: node.isMissing
            ? `Syntax error: missing expected token '${node.type}'.`
            : `Syntax error: unexpected token '${String(node.text ?? "").slice(0, 32)}'.`,
        });
        continue;
      }
      if (Array.isArray(node.children)) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          stack.push(node.children[i]);
        }
      }
    }
  }

  // Validate RAW record structure in Bus (0), Load (1), FixedShunt (2), Generator (3), Branch (4) sections
  const lines = cstDoc.lines;
  let idx = 0;
  while (idx < lines.length && lines[idx]!.isCommentOrBlank) idx++;
  if (idx >= lines.length) return syntaxDiags;
  // Skip Case Identification line
  idx++;
  // Skip up to 2 optional title lines (if they don't look like a bus record)
  for (let t = 0; t < 2 && idx < lines.length; t++) {
    const info = lines[idx]!;
    if (info.isCommentOrBlank) {
      idx++;
      continue;
    }
    const fields = extractFieldsFromCstTokens(info.tokens, content, "delimited");
    const busNum = fields[0] ? Number(fields[0].value) : NaN;
    const baseKv = fields[2] ? Number(fields[2].value) : NaN;
    const ide = fields[3] ? Number(fields[3].value) : NaN;
    const looksLikeBus =
      fields.length >= 4 &&
      Number.isInteger(busNum) &&
      busNum > 0 &&
      Number.isFinite(baseKv) &&
      baseKv >= 0 &&
      (ide === 1 || ide === 2 || ide === 3 || ide === 4);
    if (looksLikeBus) break;
    idx++;
  }

  let section = 0;
  const resolveSec = (commentLine: string, cur: number): number => {
    const upper = commentLine.toUpperCase();
    if (upper.includes("BEGIN BUS")) return 0;
    if (upper.includes("BEGIN LOAD")) return 1;
    if (upper.includes("BEGIN FIXED SHUNT")) return 2;
    if (upper.includes("BEGIN GENERATOR")) return 3;
    if (upper.includes("BEGIN BRANCH") || upper.includes("BEGIN NON-TRANSFORMER")) return 4;
    if (upper.includes("BEGIN TRANSFORMER")) return 5;
    if (upper.includes("BEGIN AREA")) return 6;
    if (upper.includes("BEGIN TWO-TERMINAL DC")) return 7;
    if (upper.includes("BEGIN VSC DC")) return 8;
    if (upper.includes("BEGIN SWITCHED SHUNT")) return 9;
    if (upper.includes("BEGIN SUBSTATION")) return 18;
    return cur + 1;
  };

  const requiredNumericCols: Record<number, number[]> = {
    0: [0, 2, 3, 7, 8],
    1: [0, 2, 5, 6],
    2: [0, 2, 3, 4],
    3: [0, 2, 3, 6],
    4: [0, 1, 3, 4],
  };

  while (idx < lines.length) {
    const info = lines[idx++]!;
    if (info.isCommentOrBlank) continue;
    const fields = extractFieldsFromCstTokens(info.tokens, content, "delimited");
    const rawVals = fields.map((f) => f.value);
    if (isPsseSectionTerminator(fields)) {
      if (rawVals[0]?.trim().toUpperCase() === "Q") break;
      section = resolveSec(info.commentText || info.line, section);
      continue;
    }
    const cols = requiredNumericCols[section];
    if (!cols) continue;

    if (fields.length === 0 || !NUMERIC_RE.test(fields[0]!.value.trim())) {
      const f0 = fields[0];
      syntaxDiags.push({
        range: f0
          ? {
              start: { line: f0.line0, character: f0.startCol0 },
              end: { line: f0.line0, character: Math.max(f0.startCol0 + 1, f0.endCol0) },
            }
          : {
              start: { line: info.row, character: 0 },
              end: { line: info.row, character: Math.max(1, info.line.length) },
            },
        severity: 1,
        code: PsseErrorCode.RAW_SYNTAX_ERROR.code,
        source: "modelscript-psse",
        message: `Syntax error in PSS/E record: expected numeric bus identifier, got '${f0?.value ?? info.line.trim()}'.`,
      });
      continue;
    }

    for (const colIdx of cols) {
      const field = fields[colIdx];
      if (!field) continue;
      const val = field.value.trim();
      if (val !== "" && !NUMERIC_RE.test(val)) {
        syntaxDiags.push({
          range: {
            start: { line: field.line0, character: field.startCol0 },
            end: { line: field.line0, character: Math.max(field.startCol0 + 1, field.endCol0) },
          },
          severity: 1,
          code: PsseErrorCode.RAW_SYNTAX_ERROR.code,
          source: "modelscript-psse",
          message: `Syntax error in PSS/E record: expected numeric value at column ${colIdx + 1}, got '${val}'.`,
        });
      }
    }
  }

  return syntaxDiags;
}

/**
 * Validates a PSS/E RAW power flow deck or DYR dynamic data file and returns diagnostics.
 * Defaults to `"fast"` tier for `<20ms` keystroke LSP responsiveness; pass `{ tier: "deep" | "formal" }` for solver/formal passes.
 */
export function validatePsse(
  content: string,
  uri: string = "model.raw",
  precomputedTree?: unknown,
  options?: { tier?: "fast" | "deep" | "formal" },
): LspDiagnostic[] {
  const lowerUri = uri.toLowerCase();
  const tier = options?.tier ?? "fast";
  try {
    if (lowerUri.endsWith(".sav")) {
      const bytes = toLatin1Bytes(content);
      if (isPsseSavBuffer(bytes) || bytes.length > 0) {
        const info = inspectPsseSavBuffer(bytes);
        return info.diagnostics.map((d) => ({
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: (d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3) as 1 | 2 | 3,
          code: d.code,
          source: "modelscript-psse",
          message: d.message,
        }));
      }
      return [];
    }

    if (lowerUri.endsWith(".out")) {
      const bytes = toLatin1Bytes(content);
      try {
        parsePsseOut(bytes);
        return [];
      } catch (err: unknown) {
        return [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 2,
            code: PsseErrorCode.RAW_SYNTAX_ERROR.code,
            source: "modelscript-psse",
            message: `PSS/E .out channel file check: ${err instanceof Error ? err.message : String(err)}`,
          },
        ];
      }
    }

    const isAuxiliaryPsseText =
      lowerUri.endsWith(".con") ||
      lowerUri.endsWith(".mon") ||
      lowerUri.endsWith(".sub") ||
      lowerUri.endsWith(".seq") ||
      lowerUri.endsWith(".dyr") ||
      isLikelyDyrContent(content);
    if (tier === "fast" && !isAuxiliaryPsseText && countLinesFast(content) > 1500) {
      const soa = parseRawToSoa(content);
      const soaDiags = lintPsseSoa(soa);
      const lineStarts = soaDiags.length > 0 ? buildLineStartOffsetsFast(content) : [];
      return soaDiags.map((d) => {
        const lineNum = Math.max(0, (d.line ?? 1) - 1);
        const colNum = Math.max(0, (d.column ?? 1) - 1);
        const lineLen = getLineLengthFromOffsets(content, lineStarts, lineNum);
        return {
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: Math.max(colNum + 1, lineLen) },
          },
          severity: (d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3) as 1 | 2 | 3,
          code: d.code,
          source: "modelscript-psse",
          message: d.message,
        };
      });
    }

    const cstDoc = getCachedCstDoc(content, uri, precomputedTree);

    if (lowerUri.endsWith(".con")) {
      const con = parseCon(content);
      const diags: LspDiagnostic[] = [];
      for (const c of con.contingencies) {
        if (c.actions.length === 0) {
          diags.push({
            range: spanToRange(c.span, cstDoc),
            severity: 2,
            code: "P5101",
            source: "modelscript-psse",
            message: `Contingency '${c.id}' declares no outage or tripping actions.`,
          });
        }
      }
      return diags;
    }

    if (lowerUri.endsWith(".mon")) {
      parseMon(content);
      return [];
    }

    if (lowerUri.endsWith(".sub")) {
      parseSub(content);
      return [];
    }

    if (lowerUri.endsWith(".seq")) {
      const seq = parseSeq(content, cstDoc);
      const diags: LspDiagnostic[] = [];
      for (const g of seq.generators) {
        if (g.zxpos <= 0 || g.zxneg <= 0 || g.zx0 <= 0) {
          diags.push({
            range: g.span ? spanToRange(g.span, cstDoc) : findSeqRecordRange(cstDoc, content, g.i),
            severity: 2,
            code: PsseErrorCode.SEQ_GENERATOR_REACTANCE_INVALID.code,
            source: "modelscript-psse",
            message: PsseErrorCode.SEQ_GENERATOR_REACTANCE_INVALID.message(
              g.id.trim() || "1",
              g.i,
              g.zxpos,
              g.zxneg,
              g.zx0,
            ),
          });
        }
      }
      for (const br of seq.branches) {
        if (Math.abs(br.r0) < 1e-9 && Math.abs(br.x0) < 1e-9) {
          diags.push({
            range: br.span ? spanToRange(br.span, cstDoc) : findSeqRecordRange(cstDoc, content, br.i),
            severity: 2,
            code: PsseErrorCode.SEQ_BRANCH_ZERO_IMPEDANCE.code,
            source: "modelscript-psse",
            message: PsseErrorCode.SEQ_BRANCH_ZERO_IMPEDANCE.message(br.i, br.j, br.ckt.trim() || "1"),
          });
        }
      }
      for (const xf of seq.transformers) {
        if (xf.cc < 1 || xf.cc > 22) {
          diags.push({
            range: xf.span ? spanToRange(xf.span, cstDoc) : findSeqRecordRange(cstDoc, content, xf.i),
            severity: 1,
            code: PsseErrorCode.SEQ_TRANSFORMER_CC_INVALID.code,
            source: "modelscript-psse",
            message: PsseErrorCode.SEQ_TRANSFORMER_CC_INVALID.message(xf.i, xf.j, xf.cc),
          });
        }
      }
      return diags;
    }

    if (uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(content)) {
      const dyr = parseDyr(content);
      const diags: LspDiagnostic[] = [];
      for (const rec of dyr.records) {
        const schema = DYR_MODEL_SCHEMAS[rec.model];
        if (schema && rec.con.length < schema.params.length) {
          diags.push({
            range: spanToRange(rec.span, cstDoc),
            severity: 2,
            code: PsseErrorCode.DYR_PARAM_COUNT_MISMATCH.code,
            source: "modelscript-psse",
            message: PsseErrorCode.DYR_PARAM_COUNT_MISMATCH.message(
              rec.model,
              rec.ibus,
              rec.con.length,
              schema.params.length,
            ),
          });
        }
        if (rec.headerKind === "usrmdl" && !schema) {
          diags.push({
            range: spanToRange(rec.span, cstDoc),
            severity: 3,
            code: PsseErrorCode.DYR_USRMDL_UNMAPPED_CUSTOM.code,
            source: "modelscript-psse",
            message: PsseErrorCode.DYR_USRMDL_UNMAPPED_CUSTOM.message(rec.model, rec.ibus),
          });
        }
        if (schema?.icons && rec.icons && rec.icons.length > 0) {
          for (let idx = 0; idx < schema.icons.length && idx < rec.icons.length; idx++) {
            const im = schema.icons[idx]!;
            const val = rec.icons[idx]!;
            if (im.validValues && typeof val === "number" && !im.validValues.includes(val)) {
              diags.push({
                range: spanToRange(rec.span, cstDoc),
                severity: 1,
                code: PsseErrorCode.DYR_ICON_INVALID_VALUE.code,
                source: "modelscript-psse",
                message: PsseErrorCode.DYR_ICON_INVALID_VALUE.message(
                  rec.model,
                  rec.ibus,
                  im.name,
                  String(val),
                  im.validValues.join(", "),
                ),
              });
            }
          }
        }
        if (schema) {
          for (let idx = 0; idx < schema.params.length && idx < rec.con.length; idx++) {
            const pm = schema.params[idx]!;
            const v = rec.con[idx]!;
            if ((pm.min !== undefined && v < pm.min) || (pm.max !== undefined && v > pm.max)) {
              diags.push({
                range: spanToRange(rec.span, cstDoc),
                severity: 2,
                code: PsseErrorCode.DYR_CON_PHYSICAL_BOUNDS.code,
                source: "modelscript-psse",
                message: PsseErrorCode.DYR_CON_PHYSICAL_BOUNDS.message(
                  rec.model,
                  rec.ibus,
                  pm.name,
                  v,
                  pm.min ?? -Infinity,
                  pm.max ?? Infinity,
                ),
              });
            }
          }
        }
        const s10 = rec.namedParams["S10"] ?? rec.namedParams["SE1"];
        const s12 = rec.namedParams["S12"] ?? rec.namedParams["SE2"];
        if (s10 !== undefined && s12 !== undefined && (s10 < 0 || s12 < 0 || (s10 > 0 && s12 < s10))) {
          diags.push({
            range: spanToRange(rec.span, cstDoc),
            severity: 1,
            code: PsseErrorCode.DYR_SATURATION_NON_MONOTONIC.code,
            source: "modelscript-psse",
            message: PsseErrorCode.DYR_SATURATION_NON_MONOTONIC.message(rec.model, rec.ibus, s10, s12),
          });
        }
        if (schema?.daeArchetype === "load_composite_cmpldw") {
          const fSum =
            (rec.namedParams["Fma"] ?? 0) +
            (rec.namedParams["Fmb"] ?? 0) +
            (rec.namedParams["Fmc"] ?? 0) +
            (rec.namedParams["Fmd"] ?? 0) +
            (rec.namedParams["Fel"] ?? 0);
          if (fSum > 1.001 || fSum < 0) {
            diags.push({
              range: spanToRange(rec.span, cstDoc),
              severity: 1,
              code: PsseErrorCode.DYR_COMPOSITE_LOAD_FRACTION_SUM.code,
              source: "modelscript-psse",
              message: PsseErrorCode.DYR_COMPOSITE_LOAD_FRACTION_SUM.message(rec.model, rec.ibus, fSum),
            });
          }
        }
        if (rec.category === "generator" && (rec.namedParams["H"] ?? 1) <= 0) {
          diags.push({
            range: spanToRange(rec.span, cstDoc),
            severity: 1,
            code: PsseErrorCode.ZERO_INERTIA_DYNAMIC_BUS.code,
            source: "modelscript-psse",
            message: PsseErrorCode.ZERO_INERTIA_DYNAMIC_BUS.message(rec.ibus),
          });
        }
      }
      return diags;
    }

    const { psseCase } = getCachedRawParse(content, uri, precomputedTree);
    const syntaxDiags = collectRawSyntaxErrors(content, cstDoc, precomputedTree);
    const diags = lintPsse(psseCase, { tier });

    return [
      ...syntaxDiags,
      ...diags.map((d) => {
        const lineNum = Math.max(0, (d.line ?? 1) - 1);
        const colNum = Math.max(0, (d.column ?? 1) - 1);
        const lineLen = cstLineLength(cstDoc, lineNum);

        return {
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: Math.max(colNum + 1, lineLen) },
          },
          severity: (d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3) as 1 | 2 | 3,
          code: d.code,
          source: "modelscript-psse",
          message: d.message,
        };
      }),
    ];
  } catch (err: unknown) {
    return [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        code: PsseErrorCode.RAW_SYNTAX_ERROR.code,
        source: "modelscript-psse",
        message: `Failed to parse PSS/E base case: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}
