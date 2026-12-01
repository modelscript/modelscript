// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Rename refactoring, Quick Fix code actions, document formatting, and domain action execution for PSS/E LSP.
 */

import type { UnifiedWorkspace } from "@modelscript/runtime";
import { findCompanionPsseDyr } from "../builtins.js";
import { lowerPsseToDae } from "../dae/psse-to-dae.js";
import { lintPsse } from "../lints/index.js";
import { extractPowerFlowNetlist, serializePowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import {
  buildCstFieldReplacementEdit,
  extractDyrCstRecords,
  extractFieldsFromCstTokens,
  isPsseSectionTerminator,
  parsePsseCstDocument,
} from "../parser/cst-tokens.js";
import { DYR_MODEL_SCHEMAS, isLikelyDyrContent, parseDyr } from "../parser/dyr-parser.js";
import { parseRaw, writeRaw } from "../parser/raw-parser.js";
import { psseToModelica } from "../projections/psse-to-modelica.js";
import { psseToEmtNetlist } from "../projections/psse-to-pscad.js";
import { resolveDyrModelSchema } from "../schema/index.js";
import {
  analyzeN1Contingencies,
  calculateShortCircuit,
  formatPowerFlowReport,
  simulatePsseTransient,
  solvePowerFlow,
} from "../solver/ac-powerflow.js";
import type { PsseCase } from "../types.js";
import {
  applyOffsetPatches,
  fullCstDocRange,
  getCachedCstDoc,
  getCachedRawParse,
  offsetToLspPosition,
  resolveTargetBusAtPosition,
} from "./cache-and-utils.js";
import type { LspCodeAction, LspDiagnostic, LspPosition, LspRange, LspTextEdit, LspWorkspaceEdit } from "./types.js";

/**
 * Atomic Bus Renumbering (F2 Rename Symbol) across `.raw` (Bus, Load, Shunt, Generator I/IREG,
 * Branch I/J, Transformer I/J/K/CONT1, Switched Shunt, HVDC) and companion `.dyr` (`IBUS`)
 * using surgical WASM CST token replacement via `CstUnparser` so comments and formatting remain intact.
 */
export function getPsseRenameEdits(
  content: string,
  position: LspPosition,
  newName: string,
  uri: string = "model.raw",
  workspace?: UnifiedWorkspace,
): LspWorkspaceEdit | undefined {
  const newBusNum = Number.parseInt(newName.trim(), 10);
  if (!Number.isFinite(newBusNum) || newBusNum <= 0 || newBusNum > 999997) {
    return undefined;
  }

  try {
    const { cstDoc, psseCase } = getCachedRawParse(content, uri);
    const oldBusNum = resolveTargetBusAtPosition(psseCase, cstDoc, content, position);
    if (oldBusNum === undefined || oldBusNum === newBusNum) return undefined;
    if (psseCase.buses.has(newBusNum)) return undefined;

    const rawPatches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
    const patchFieldIfBus = (line1: number | undefined, colIdx: number, preserveNegative = false) => {
      if (!line1) return;
      const cstLine = cstDoc.byRow.get(line1 - 1);
      if (!cstLine) return;
      const fields = extractFieldsFromCstTokens(cstLine.tokens, content, "delimited");
      const field = fields[colIdx];
      if (!field) return;
      const parsedVal = Number.parseInt(field.value, 10);
      if (preserveNegative && Math.abs(parsedVal) === oldBusNum) {
        const replacement = parsedVal < 0 ? `-${newBusNum}` : String(newBusNum);
        rawPatches.push(buildCstFieldReplacementEdit(field, replacement));
      } else if (parsedVal === oldBusNum) {
        rawPatches.push(buildCstFieldReplacementEdit(field, String(newBusNum)));
      }
    };

    const bus = psseCase.buses.get(oldBusNum);
    if (bus) patchFieldIfBus(bus.span?.line, 0);
    for (const l of psseCase.loads) {
      if (l.i === oldBusNum) patchFieldIfBus(l.span?.line, 0);
    }
    for (const s of psseCase.fixedShunts) {
      if (s.i === oldBusNum) patchFieldIfBus(s.span?.line, 0);
    }
    for (const g of psseCase.generators) {
      if (g.i === oldBusNum) patchFieldIfBus(g.span?.line, 0);
      if (g.ireg === oldBusNum) patchFieldIfBus(g.span?.line, 7);
    }
    for (const br of psseCase.branches) {
      if (br.i === oldBusNum) patchFieldIfBus(br.span?.line, 0);
      if (Math.abs(br.j) === oldBusNum) patchFieldIfBus(br.span?.line, 1, true);
    }
    for (const xf of psseCase.transformers) {
      if (xf.span) {
        if (xf.i === oldBusNum) patchFieldIfBus(xf.span.line, 0);
        if (xf.j === oldBusNum) patchFieldIfBus(xf.span.line, 1);
        if (xf.k === oldBusNum) patchFieldIfBus(xf.span.line, 2);
        if (xf.cont1 === oldBusNum) patchFieldIfBus(xf.span.line + 2, 7);
      }
    }
    for (const area of psseCase.areas) {
      if (area.isw === oldBusNum) patchFieldIfBus(area.span?.line, 1);
    }
    for (const dc of psseCase.twoTerminalDc) {
      if (dc.span) {
        if (dc.ipr === oldBusNum) patchFieldIfBus(dc.span.line + 1, 0);
        if (dc.ipi === oldBusNum) patchFieldIfBus(dc.span.line + 2, 0);
      }
    }
    for (const vsc of psseCase.vscDc) {
      if (vsc.span) {
        if (vsc.ibus1 === oldBusNum) patchFieldIfBus(vsc.span.line + 1, 0);
        if (vsc.ibus2 === oldBusNum) patchFieldIfBus(vsc.span.line + 2, 0);
      }
    }
    for (const sw of psseCase.switchedShunts) {
      if (sw.i === oldBusNum) patchFieldIfBus(sw.span?.line, 0);
      if (sw.swrem === oldBusNum) patchFieldIfBus(sw.span?.line, 6);
    }

    const updatedRaw = applyOffsetPatches(content, rawPatches);
    const changes: Record<string, LspTextEdit[]> = {
      [uri]: [
        {
          range: fullCstDocRange(cstDoc),
          newText: updatedRaw,
        },
      ],
    };

    const companionDyr = workspace ? findCompanionPsseDyr(workspace, uri) : undefined;
    if (companionDyr) {
      const dyrSource = workspace?.getDocument(companionDyr.uri)?.text ?? "";
      if (dyrSource) {
        const dyrCst = parsePsseCstDocument(dyrSource);
        const cstRecs = extractDyrCstRecords(dyrCst);
        const dyrPatches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
        for (const rec of cstRecs) {
          if (rec.ibusField && Number.parseInt(rec.ibusField.value, 10) === oldBusNum) {
            dyrPatches.push(buildCstFieldReplacementEdit(rec.ibusField, String(newBusNum)));
          }
          if (rec.jbusField && Number.parseInt(rec.jbusField.value, 10) === oldBusNum) {
            dyrPatches.push(buildCstFieldReplacementEdit(rec.jbusField, String(newBusNum)));
          }
          const schema = resolveDyrModelSchema(rec.modelName);
          if (schema?.icons) {
            for (let i = 0; i < schema.icons.length && i < rec.iconFields.length; i++) {
              if (schema.icons[i]!.type === "bus" && Number.parseInt(rec.iconFields[i]!.value, 10) === oldBusNum) {
                dyrPatches.push(buildCstFieldReplacementEdit(rec.iconFields[i]!, String(newBusNum)));
              }
            }
          }
        }
        if (dyrPatches.length > 0) {
          changes[companionDyr.uri] = [
            {
              range: fullCstDocRange(dyrCst),
              newText: applyOffsetPatches(dyrSource, dyrPatches),
            },
          ];
        }
      }
    }

    return { changes };
  } catch {
    return undefined;
  }
}

/**
 * Provides deterministic Quick Fix Code Actions for PSS/E diagnostics (`P2001`, `P2002`, `P3001`, `P3002`, `P4003`, `P5001`)
 * using surgical WASM CST token/record patches.
 */
export function getPsseCodeActions(
  content: string,
  _range: LspRange,
  diagnostics: LspDiagnostic[],
  uri: string = "model.raw",
): LspCodeAction[] {
  const actions: LspCodeAction[] = [];
  if (diagnostics.length === 0) return actions;

  const cstDoc = getCachedCstDoc(content, uri);
  const fullDocRange = fullCstDocRange(cstDoc);
  let cachedRawCase: PsseCase | undefined;
  const getRawCase = (): PsseCase => {
    if (!cachedRawCase) {
      cachedRawCase = getCachedRawParse(content, uri).psseCase;
    }
    return cachedRawCase;
  };

  const toTextEdits = (patches: Array<{ startOffset: number; endOffset: number; newText: string }>): LspTextEdit[] => {
    const byLine = new Map<number, Array<{ startOffset: number; endOffset: number; newText: string }>>();
    for (const p of patches) {
      const row = offsetToLspPosition(cstDoc, content, p.startOffset).line;
      let list = byLine.get(row);
      if (!list) {
        list = [];
        byLine.set(row, list);
      }
      list.push(p);
    }
    const edits: LspTextEdit[] = [];
    for (const [row, linePatches] of byLine) {
      const lineInfo = cstDoc.byRow.get(row);
      if (!lineInfo) {
        for (const p of linePatches) {
          edits.push({
            range: {
              start: offsetToLspPosition(cstDoc, content, p.startOffset),
              end: offsetToLspPosition(cstDoc, content, p.endOffset),
            },
            newText: p.newText,
          });
        }
        continue;
      }
      let editedLine = lineInfo.line;
      for (const p of [...linePatches].sort((a, b) => b.startOffset - a.startOffset)) {
        const relStart = p.startOffset - lineInfo.startOffset;
        const relEnd = p.endOffset - lineInfo.startOffset;
        if (relStart >= 0 && relEnd <= editedLine.length) {
          editedLine = editedLine.slice(0, relStart) + p.newText + editedLine.slice(relEnd);
        }
      }
      edits.push({
        range: {
          start: { line: row, character: 0 },
          end: { line: row, character: lineInfo.line.length },
        },
        newText: editedLine,
      });
    }
    return edits;
  };

  const patchCsvField = (
    patches: Array<{ startOffset: number; endOffset: number; newText: string }>,
    line1: number | undefined,
    colIdx: number,
    newVal: string,
  ): boolean => {
    if (!line1) return false;
    const cstLine = cstDoc.byRow.get(line1 - 1);
    if (!cstLine) return false;
    const fields = extractFieldsFromCstTokens(cstLine.tokens, content, "delimited");
    const field = fields[colIdx];
    if (!field || field.tokenType === "empty") return false;
    patches.push(buildCstFieldReplacementEdit(field, newVal));
    return true;
  };

  for (const diag of diagnostics) {
    try {
      if (diag.code === "P2001") {
        // Bus is disconnected: mark as Isolated (IDE = 4)
        const m = diag.message.match(/Bus\s+'?(\d+)'?/i);
        const busId = m ? parseInt(m[1]!, 10) : NaN;
        if (Number.isFinite(busId)) {
          const psseCase = getRawCase();
          const bus = psseCase.buses.get(busId);
          if (bus && bus.ide !== 4) {
            const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
            const patched = patchCsvField(patches, bus.span?.line, 3, "4");
            const edits: LspTextEdit[] =
              patched && patches.length > 0
                ? toTextEdits(patches)
                : [
                    {
                      range: fullDocRange,
                      newText: (() => {
                        const cloned = parseRaw(content, cstDoc);
                        const b = cloned.buses.get(busId);
                        if (b) b.ide = 4;
                        return writeRaw(cloned);
                      })(),
                    },
                  ];
            actions.push({
              title: `Set Bus ${busId} type to Isolated (IDE = 4)`,
              kind: "quickfix",
              diagnostics: [diag],
              isPreferred: true,
              edit: { changes: { [uri]: edits } },
            });
          }
        }
      } else if (diag.code === "P2002") {
        // Missing Slack bus: promote first PV or PQ bus to Slack (IDE = 3)
        const psseCase = getRawCase();
        const candidate =
          Array.from(psseCase.buses.values()).find((b) => b.ide === 2) ?? Array.from(psseCase.buses.values())[0];
        if (candidate) {
          const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
          const patched = patchCsvField(patches, candidate.span?.line, 3, "3");
          const edits: LspTextEdit[] =
            patched && patches.length > 0
              ? toTextEdits(patches)
              : [
                  {
                    range: fullDocRange,
                    newText: (() => {
                      const cloned = parseRaw(content, cstDoc);
                      const c = cloned.buses.get(candidate.i);
                      if (c) c.ide = 3;
                      return writeRaw(cloned);
                    })(),
                  },
                ];
          actions.push({
            title: `Promote Bus ${candidate.i} (${candidate.name}) to Swing/Slack Bus (IDE = 3)`,
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: { changes: { [uri]: edits } },
          });
        }
      } else if (diag.code === "P3001") {
        // Inverted Qmin / Qmax limits on generator (cols 4=QT, 5=QB)
        const psseCase = getRawCase();
        const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
        let fixed = false;
        for (const g of psseCase.generators) {
          if (g.qb > g.qt) {
            patchCsvField(patches, g.span?.line, 4, g.qb.toFixed(3));
            patchCsvField(patches, g.span?.line, 5, g.qt.toFixed(3));
            fixed = true;
          }
        }
        if (fixed) {
          const edits: LspTextEdit[] =
            patches.length > 0
              ? toTextEdits(patches)
              : [
                  {
                    range: fullDocRange,
                    newText: (() => {
                      const cloned = parseRaw(content, cstDoc);
                      for (const g of cloned.generators) {
                        if (g.qb > g.qt) {
                          const tmp = g.qb;
                          g.qb = g.qt;
                          g.qt = tmp;
                        }
                      }
                      return writeRaw(cloned);
                    })(),
                  },
                ];
          actions.push({
            title: "Swap inverted generator reactive limits (Qmin / Qmax)",
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: { changes: { [uri]: edits } },
          });
        }
      } else if (diag.code === "P3002") {
        // Inverted Pmin / Pmax limits on generator (cols 16=PT, 17=PB; +1 in v35)
        const psseCase = getRawCase();
        const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
        let fixed = false;
        for (const g of psseCase.generators) {
          if (g.pb > g.pt) {
            const cstLine = g.span ? cstDoc.byRow.get(g.span.line - 1) : undefined;
            const fields = cstLine ? extractFieldsFromCstTokens(cstLine.tokens, content, "delimited") : [];
            const off = psseCase.header.rev >= 35 && fields.length >= 20 ? 1 : 0;
            patchCsvField(patches, g.span?.line, 16 + off, g.pb.toFixed(3));
            patchCsvField(patches, g.span?.line, 17 + off, g.pt.toFixed(3));
            fixed = true;
          }
        }
        if (fixed) {
          const edits: LspTextEdit[] =
            patches.length > 0
              ? toTextEdits(patches)
              : [
                  {
                    range: fullDocRange,
                    newText: (() => {
                      const cloned = parseRaw(content, cstDoc);
                      for (const g of cloned.generators) {
                        if (g.pb > g.pt) {
                          const tmp = g.pb;
                          g.pb = g.pt;
                          g.pt = tmp;
                        }
                      }
                      return writeRaw(cloned);
                    })(),
                  },
                ];
          actions.push({
            title: "Swap inverted generator active power limits (Pmin / Pmax)",
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: { changes: { [uri]: edits } },
          });
        }
      } else if (diag.code === "P4003") {
        // Off-nominal tap ratio out of [0.8, 1.2] range: clamp to 1.000 (line+2 col 0 = WINDV1, line+3 col 0 = WINDV2)
        const psseCase = getRawCase();
        const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
        let fixed = false;
        for (const xf of psseCase.transformers) {
          if (xf.windv1 < 0.8 || xf.windv1 > 1.2) {
            if (xf.span) patchCsvField(patches, xf.span.line + 2, 0, "1.0000");
            fixed = true;
          }
          if (xf.windv2 < 0.8 || xf.windv2 > 1.2) {
            if (xf.span) patchCsvField(patches, xf.span.line + 3, 0, "1.0000");
            fixed = true;
          }
        }
        if (fixed) {
          const edits: LspTextEdit[] =
            patches.length > 0
              ? toTextEdits(patches)
              : [
                  {
                    range: fullDocRange,
                    newText: (() => {
                      const cloned = parseRaw(content, cstDoc);
                      for (const xf of cloned.transformers) {
                        if (xf.windv1 < 0.8 || xf.windv1 > 1.2) xf.windv1 = 1.0;
                        if (xf.windv2 < 0.8 || xf.windv2 > 1.2) xf.windv2 = 1.0;
                      }
                      return writeRaw(cloned);
                    })(),
                  },
                ];
          actions.push({
            title: "Reset transformer off-nominal tap ratio to 1.000 p.u.",
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: { changes: { [uri]: edits } },
          });
        }
      } else if (diag.code === "P5001") {
        // Missing CON parameters in .dyr record
        const dyr = parseDyr(content);
        const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
        let fixed = false;
        for (const rec of dyr.records) {
          const schema = DYR_MODEL_SCHEMAS[rec.model];
          if (schema && rec.con.length < schema.params.length) {
            while (rec.con.length < schema.params.length) {
              rec.con.push(0.0);
            }
            fixed = true;
            if (rec.span) {
              const paddedModel = `'${rec.model.padEnd(6, " ")}'`;
              patches.push({
                startOffset: rec.span.startOffset,
                endOffset: rec.span.endOffset,
                newText: `${rec.ibus} ${paddedModel} ${rec.id} ${rec.con.join(" ")} /`,
              });
            }
          }
        }
        if (fixed) {
          const edits: LspTextEdit[] =
            patches.length > 0
              ? toTextEdits(patches)
              : [
                  {
                    range: fullDocRange,
                    newText:
                      dyr.records
                        .map((r) => `${r.ibus} '${r.model.padEnd(6, " ")}' ${r.id} ${r.con.join(" ")} /`)
                        .join("\n") + "\n",
                  },
                ];
          actions.push({
            title: "Pad missing dynamic model CON parameters with defaults",
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: { changes: { [uri]: edits } },
          });
        }
      }
    } catch {}
  }

  return actions;
}

/**
 * Formats a PSS/E `.raw` or `.dyr` document cleanly while preserving comments,
 * `ICON`s, `USRMDL` headers, `@!` metadata, and section boundaries.
 */
export function formatPsseDocument(content: string, uri: string = "model.raw"): string {
  const lowerUri = uri.toLowerCase();
  if (lowerUri.endsWith(".dyr") || isLikelyDyrContent(content)) {
    const dyr = parseDyr(content);
    const patches: Array<{ startOffset: number; endOffset: number; newText: string }> = [];
    for (const rec of dyr.records) {
      if (!rec.span || rec.span.startOffset === undefined || rec.span.endOffset === undefined) continue;
      const paddedModel = `'${rec.model.padEnd(6, " ")}'`;
      const iconPart =
        rec.icons && rec.icons.length > 0
          ? rec.icons.map((v) => (typeof v === "string" ? `'${v}'` : String(v))).join(" ") + " "
          : "";
      const cons = rec.con.map((v) => Number(v.toPrecision(6)).toString().padStart(8, " ")).join(" ");
      const trailing = `${iconPart}${cons}`.trim();

      let head: string;
      if (rec.headerKind === "usrmdl" && rec.usrMeta) {
        const u = rec.usrMeta;
        head = `${String(rec.ibus).padStart(6, " ")} 'USRMDL' '${rec.id.padEnd(2, " ")}' ${paddedModel} ${u.ic} ${u.it} ${u.ni} ${u.nc} ${u.ns} ${u.nv} ${trailing}`;
      } else if (rec.headerKind === "branch" && rec.jbus && rec.jbus > 0) {
        head = `${String(rec.ibus).padStart(6, " ")} ${String(rec.jbus).padStart(6, " ")} '${(rec.ckt ?? rec.id).padEnd(2, " ")}' ${paddedModel} ${trailing}`;
      } else if (rec.deviceName) {
        head = `'${rec.deviceName}' ${paddedModel} ${trailing}`;
      } else if (rec.headerKind === "bus") {
        head = `${String(rec.ibus).padStart(6, " ")} ${paddedModel} ${trailing}`;
      } else {
        head = `${String(rec.ibus).padStart(6, " ")} ${paddedModel} '${rec.id.padEnd(2, " ")}' ${trailing}`;
      }

      // Preserve inline comment after the closing slash `/` within the record span if present
      const rawSlice = content.slice(rec.span.startOffset, rec.span.endOffset);
      let inSingle = false;
      let inDouble = false;
      let slashIdx = -1;
      for (let i = 0; i < rawSlice.length; i++) {
        const ch = rawSlice[i]!;
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === "/" && !inSingle && !inDouble) {
          slashIdx = i;
          break;
        }
      }
      const afterSlash = slashIdx >= 0 ? rawSlice.slice(slashIdx + 1) : "";
      patches.push({
        startOffset: rec.span.startOffset,
        endOffset: rec.span.endOffset,
        newText: `${head} /${afterSlash}`,
      });
    }

    let formatted = patches.length > 0 ? applyOffsetPatches(content, patches) : content;
    if (!formatted.trimStart().startsWith("@!")) {
      formatted = `@! IBUS  'MODEL ' ID   CON(1) ... CON(N) /\n${formatted}`;
    }
    return formatted.endsWith("\n") ? formatted : `${formatted}\n`;
  }

  // Only format PSS/E .raw files; leave .seq/.con/.mon/.sub/.idv/.sav/.out untouched.
  if (
    lowerUri.endsWith(".seq") ||
    lowerUri.endsWith(".con") ||
    lowerUri.endsWith(".mon") ||
    lowerUri.endsWith(".sub") ||
    lowerUri.endsWith(".idv") ||
    lowerUri.endsWith(".sav") ||
    lowerUri.endsWith(".out")
  ) {
    return content;
  }

  // Normalize comma-delimited field spacing per CST line while preserving comments, `@!` headers, and all sections verbatim
  const cstDoc = getCachedCstDoc(content, uri);
  const outLines: string[] = [];
  for (const info of cstDoc.lines) {
    if (info.isCommentOrBlank) {
      outLines.push(info.line);
      continue;
    }
    const fields = extractFieldsFromCstTokens(info.tokens, content, "delimited");
    if (fields.length === 0 || isPsseSectionTerminator(fields)) {
      outLines.push(info.line);
      continue;
    }
    const lastFieldEnd = fields[fields.length - 1]!.endOffset - info.startOffset;
    const formattedFields = fields
      .map((f) => (f.tokenType === "QuotedString" ? `'${f.value.replaceAll("'", "''")}'` : f.value))
      .join(", ");
    const trailing = info.line.slice(Math.max(0, lastFieldEnd));
    outLines.push(`${formattedFields}${trailing}`);
  }
  const joined = outLines.join("\n");
  return content.endsWith("\n") && !joined.endsWith("\n") ? `${joined}\n` : joined;
}

/**
 * Executes domain actions on a PSS/E model.
 */
export async function executePsseAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const content =
    typeof args["content"] === "string"
      ? args["content"]
      : typeof args["documentText"] === "string"
        ? args["documentText"]
        : "";
  const uriArg = typeof args["uri"] === "string" ? args["uri"] : "model.raw";
  const psseCase: PsseCase = getCachedRawParse(content, uriArg).psseCase;
  if (typeof args["dyrText"] === "string" && args["dyrText"].trim().length > 0) {
    psseCase.dyr = parseDyr(args["dyrText"]);
  }
  const caseTitle = psseCase.title1 || `PSS/E Grid (Rev ${psseCase.header.rev})`;

  switch (action) {
    case "lint":
    case "lint_psse_case":
      return lintPsse(psseCase);

    case "extract_netlist":
    case "extract_powerflow_netlist": {
      const netlist = extractPowerFlowNetlist(psseCase);
      return serializePowerFlowNetlist(netlist, caseTitle);
    }

    case "to_modelica":
    case "export_psse_modelica":
      return psseToModelica(psseCase);

    case "to_pscad":
    case "export_psse_pscad":
      return psseToEmtNetlist(psseCase);

    case "to_dae":
    case "export_psse_dae": {
      const dae = lowerPsseToDae(psseCase);
      return {
        varCount: dae.varCount,
        eqCount: dae.eqCount,
      };
    }

    case "solve_powerflow": {
      const sol = solvePowerFlow(psseCase);
      return {
        ...sol,
        reportText: formatPowerFlowReport(sol, caseTitle),
      };
    }

    case "n1_contingency":
    case "analyze_n1_contingencies":
      return analyzeN1Contingencies(psseCase);

    case "short_circuit":
    case "solve_short_circuit":
      return calculateShortCircuit(psseCase);

    case "simulate":
    case "simulate_transient":
    case "simulate_psse_transient":
      return simulatePsseTransient(psseCase, {
        stopTime: typeof args["stopTime"] === "number" ? args["stopTime"] : undefined,
        timeStep: typeof args["timeStep"] === "number" ? args["timeStep"] : undefined,
        faultBus: typeof args["faultBus"] === "number" ? args["faultBus"] : undefined,
        faultStartSec: typeof args["faultStartSec"] === "number" ? args["faultStartSec"] : undefined,
        faultClearSec: typeof args["faultClearSec"] === "number" ? args["faultClearSec"] : undefined,
        dyr: psseCase.dyr,
      });

    case "format":
      return formatPsseDocument(content, typeof args["uri"] === "string" ? args["uri"] : "model.raw");

    default:
      throw new Error(`Unknown PSS/E action: ${action}`);
  }
}
