// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — RFD tNavigator Deck Parser.
 *
 * Strips tNavigator-only workflow/UQ/HM/arithmetic blocks (`ARITHMETIC`,
 * `USER_FUNCTION`, `UNCERTAINTY`, `HM_PARAMETER`, `HM_OBJECTIVE`,
 * `PYTHON_SCRIPT` / `END_PYTHON_SCRIPT`), delegates the underlying ECLIPSE
 * reservoir deck to `parseEclipse`, and parses all tNavigator extensions into
 * a structured `TNavigatorDeck`.
 */

import { type EclipseRange, parseEclipse } from "@modelscript/eclipse";
import type {
  TNavigatorArithmeticExpr,
  TNavigatorDeck,
  TNavigatorDistribution,
  TNavigatorHmMetric,
  TNavigatorHmObjective,
  TNavigatorUncertaintyParam,
  TNavigatorUserFunction,
} from "../types.js";

const TNAV_BLOCK_KEYWORDS = new Set([
  "ARITHMETIC",
  "USER_FUNCTION",
  "UNCERTAINTY",
  "HM_PARAMETER",
  "HM_OBJECTIVE",
  "PYTHON_SCRIPT",
]);

const ECLIPSE_BOUNDARY_KEYWORDS = new Set([
  "RUNSPEC",
  "GRID",
  "EDIT",
  "PROPS",
  "REGIONS",
  "SOLUTION",
  "SUMMARY",
  "SCHEDULE",
  "END",
  "TITLE",
  "DIMENS",
  "START",
  "OIL",
  "WATER",
  "GAS",
  "DISGAS",
  "VAPOIL",
  "FIELD",
  "METRIC",
  "LAB",
  "DX",
  "DY",
  "DZ",
  "TOPS",
  "PORO",
  "PERMX",
  "PERMY",
  "PERMZ",
  "DENSITY",
  "PVTW",
  "PVDO",
  "PVDG",
  "SWOF",
  "SGOF",
  "EQUIL",
  "PRESSURE",
  "SWAT",
  "SOIL",
  "SGAS",
  "WELSPECS",
  "COMPDAT",
  "WCONPROD",
  "WCONINJE",
  "TSTEP",
  "INCLUDE",
  ...TNAV_BLOCK_KEYWORDS,
]);

const VALID_DISTRIBUTIONS = new Set<TNavigatorDistribution>(["UNIFORM", "NORMAL", "LOGNORMAL", "TRIANGULAR"]);
const VALID_HM_METRICS = new Set<TNavigatorHmMetric>(["WOPR", "WWPR", "WGPR", "WBHP", "FOPR", "FPR"]);

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble && ch === "-" && line[i + 1] === "-") {
      return line.slice(0, i);
    }
  }
  return line;
}

function makeRange(
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
  startOffset: number,
  endOffset: number,
): EclipseRange {
  return { startLine, startColumn, endLine, endColumn, startOffset, endOffset };
}

function tokenizeRecordLine(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quoteChar: string | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quoteChar !== null) {
      if (ch === quoteChar) {
        tokens.push(cur);
        cur = "";
        quoteChar = null;
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      quoteChar = ch;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === ",") {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }

    if (ch === "/") {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      tokens.push("/");
      continue;
    }

    cur += ch;
  }

  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

function parseDistribution(raw: string | undefined): TNavigatorDistribution {
  const upper = (raw ?? "UNIFORM").toUpperCase() as TNavigatorDistribution;
  return VALID_DISTRIBUTIONS.has(upper) ? upper : "UNIFORM";
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  if (!raw || raw === "1*" || raw.endsWith("*")) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseUncertaintyRecord(tokens: string[], range: EclipseRange): TNavigatorUncertaintyParam | null {
  if (tokens.length === 0) return null;

  // Check if key=value syntax is used after the name (or anywhere)
  const kv = new Map<string, string>();
  const positional: string[] = [];
  for (const tok of tokens) {
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0) {
      const k = tok.slice(0, eqIdx).trim().toUpperCase();
      const v = tok.slice(eqIdx + 1).trim();
      kv.set(k, v);
    } else {
      positional.push(tok);
    }
  }

  const name = kv.get("NAME") ?? positional[0] ?? "param";
  const targetProperty = kv.get("TARGET") ?? kv.get("PROPERTY") ?? kv.get("PARAM") ?? positional[1] ?? "PORO";
  const distribution = parseDistribution(kv.get("DIST") ?? kv.get("DISTRIBUTION") ?? positional[2]);

  const minVal = parseOptionalNumber(kv.get("MIN") ?? positional[3]) ?? 0.0;
  const maxVal = parseOptionalNumber(kv.get("MAX") ?? positional[4]) ?? 1.0;

  let mean = parseOptionalNumber(kv.get("MEAN"));
  let stdDev = parseOptionalNumber(kv.get("STDDEV") ?? kv.get("STD") ?? kv.get("SIGMA"));
  let mode = parseOptionalNumber(kv.get("MODE"));

  if (distribution === "TRIANGULAR") {
    if (mode === undefined && positional.length >= 6) {
      mode = parseOptionalNumber(positional[5]);
    }
  } else if (distribution === "NORMAL" || distribution === "LOGNORMAL") {
    if (positional.length >= 7) {
      mean = mean ?? parseOptionalNumber(positional[5]);
      stdDev = stdDev ?? parseOptionalNumber(positional[6]);
    } else if (positional.length === 6) {
      stdDev = stdDev ?? parseOptionalNumber(positional[5]);
    }
  } else if (positional.length >= 6 && mean === undefined) {
    mean = parseOptionalNumber(positional[5]);
  }

  return {
    name,
    targetProperty,
    distribution,
    min: minVal,
    max: maxVal,
    ...(mean !== undefined ? { mean } : {}),
    ...(stdDev !== undefined ? { stdDev } : {}),
    ...(mode !== undefined ? { mode } : {}),
    range,
  };
}

function isHmMetric(raw: string | undefined): raw is TNavigatorHmMetric {
  if (!raw) return false;
  return VALID_HM_METRICS.has(raw.toUpperCase() as TNavigatorHmMetric);
}

function parseHmObjectiveRecord(tokens: string[], range: EclipseRange): TNavigatorHmObjective | null {
  if (tokens.length === 0) return null;

  const kv = new Map<string, string>();
  const positional: string[] = [];
  for (const tok of tokens) {
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0) {
      const k = tok.slice(0, eqIdx).trim().toUpperCase();
      const v = tok.slice(eqIdx + 1).trim();
      kv.set(k, v);
    } else {
      positional.push(tok);
    }
  }

  if (kv.size > 0) {
    const name = kv.get("NAME") ?? positional[0] ?? "obj";
    const wellRaw = kv.get("WELL") ?? kv.get("WELLNAME");
    const metricRaw = (kv.get("METRIC") ?? "FOPR").toUpperCase();
    const metric: TNavigatorHmMetric = isHmMetric(metricRaw) ? metricRaw : "FOPR";
    const observedValue = parseOptionalNumber(kv.get("OBS") ?? kv.get("OBSERVED") ?? kv.get("VALUE")) ?? 0.0;
    const weight = parseOptionalNumber(kv.get("WEIGHT") ?? kv.get("WT")) ?? 1.0;
    return {
      name,
      ...(wellRaw && wellRaw !== "1*" ? { wellName: wellRaw } : {}),
      metric,
      observedValue,
      weight,
      range,
    };
  }

  const name = positional[0] ?? "obj";
  let wellName: string | undefined;
  let metric: TNavigatorHmMetric = "FOPR";
  let observedValue = 0.0;
  let weight = 1.0;

  if (isHmMetric(positional[1])) {
    metric = positional[1].toUpperCase() as TNavigatorHmMetric;
    if (positional.length >= 5 && parseOptionalNumber(positional[2]) === undefined) {
      wellName = positional[2] === "1*" ? undefined : positional[2];
      observedValue = parseOptionalNumber(positional[3]) ?? 0.0;
      weight = parseOptionalNumber(positional[4]) ?? 1.0;
    } else {
      observedValue = parseOptionalNumber(positional[2]) ?? 0.0;
      weight = parseOptionalNumber(positional[3]) ?? 1.0;
    }
  } else if (isHmMetric(positional[2])) {
    wellName = positional[1] && positional[1] !== "1*" ? positional[1] : undefined;
    metric = positional[2].toUpperCase() as TNavigatorHmMetric;
    observedValue = parseOptionalNumber(positional[3]) ?? 0.0;
    weight = parseOptionalNumber(positional[4]) ?? 1.0;
  } else {
    observedValue = parseOptionalNumber(positional[2]) ?? 0.0;
    weight = parseOptionalNumber(positional[3]) ?? 1.0;
  }

  return {
    name,
    ...(wellName !== undefined ? { wellName } : {}),
    metric,
    observedValue,
    weight,
    range,
  };
}

function parseUserFunctionLine(rawText: string, range: EclipseRange): TNavigatorUserFunction | null {
  const cleaned = rawText
    .trim()
    .replace(/\/\s*$/, "")
    .trim();
  if (!cleaned) return null;

  // Match: ['"]?name['"]?(arg1, arg2) = body
  const fnMatch = /^['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\(([^)]*)\)\s*(?:=|:)?\s*(.+)$/.exec(cleaned);
  if (fnMatch) {
    const name = fnMatch[1] ?? "fn";
    const argsRaw = fnMatch[2] ?? "";
    const body = (fnMatch[3] ?? "").trim();
    const args = argsRaw
      .split(",")
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
    return { name, args, body, range };
  }

  // Fallback token form: 'name' 'a,b' 'body'
  const toks = tokenizeRecordLine(cleaned).filter((t) => t !== "/");
  if (toks.length >= 2) {
    const name = toks[0] ?? "fn";
    if (toks.length === 2) {
      return { name, args: [], body: toks[1] ?? "", range };
    }
    const args = (toks[1] ?? "")
      .split(/[,\s]+/)
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
    const body = toks.slice(2).join(" ");
    return { name, args, body, range };
  }

  return null;
}

export function parseTNavigator(
  source: string,
  filename?: string,
  includeResolver?: (includePath: string) => string | undefined,
): TNavigatorDeck {
  const rawLines = source.split("\n");
  const strippedLines: string[] = [];

  const arithmeticBlocks: TNavigatorArithmeticExpr[] = [];
  const userFunctions: TNavigatorUserFunction[] = [];
  const uncertaintyParams: TNavigatorUncertaintyParam[] = [];
  const hmObjectives: TNavigatorHmObjective[] = [];
  const workflowScripts: string[] = [];
  const emptyArithmeticRanges: EclipseRange[] = [];
  const unclosedWorkflowRanges: EclipseRange[] = [];

  type BlockKind = "ARITHMETIC" | "USER_FUNCTION" | "UNCERTAINTY" | "HM_PARAMETER" | "HM_OBJECTIVE" | "PYTHON_SCRIPT";

  let activeBlock: BlockKind | null = null;
  let blockStartLine = 1;
  let blockStartOffset = 0;
  let arithmeticCountInBlock = 0;
  let pythonLines: string[] = [];
  let recordTokens: string[] = [];
  let recordStartLine = 1;
  let recordStartOffset = 0;

  let lineOffset = 0;

  const flushRecord = (endLine: number, endColumn: number, endOffset: number) => {
    if (recordTokens.length === 0 || !activeBlock) return;
    const range = makeRange(recordStartLine, 1, endLine, endColumn, recordStartOffset, endOffset);
    if (activeBlock === "UNCERTAINTY" || activeBlock === "HM_PARAMETER") {
      const param = parseUncertaintyRecord(recordTokens, range);
      if (param) uncertaintyParams.push(param);
    } else if (activeBlock === "HM_OBJECTIVE") {
      const obj = parseHmObjectiveRecord(recordTokens, range);
      if (obj) hmObjectives.push(obj);
    }
    recordTokens = [];
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? "";
    const lineNum = i + 1;
    const lineLen = rawLine.length;

    if (activeBlock === "PYTHON_SCRIPT") {
      strippedLines.push(`-- [tnavigator PYTHON_SCRIPT stripped]`);
      const trimmedUpper = stripComment(rawLine).trim().toUpperCase();
      if (
        trimmedUpper === "END_PYTHON_SCRIPT" ||
        trimmedUpper.startsWith("END_PYTHON_SCRIPT ") ||
        trimmedUpper === "END_PYTHON_SCRIPT/"
      ) {
        workflowScripts.push(pythonLines.join("\n"));
        pythonLines = [];
        activeBlock = null;
      } else {
        pythonLines.push(rawLine.replace(/\r$/, ""));
      }
      lineOffset += lineLen + 1;
      continue;
    }

    const noComment = stripComment(rawLine).replace(/\r$/, "");
    const trimmed = noComment.trim();
    const firstWordMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    const firstWordUpper = firstWordMatch ? (firstWordMatch[1] ?? "").toUpperCase() : "";

    if (activeBlock === null) {
      if (TNAV_BLOCK_KEYWORDS.has(firstWordUpper)) {
        const rest = trimmed.slice(firstWordUpper.length).trim();
        activeBlock = firstWordUpper as BlockKind;
        blockStartLine = lineNum;
        blockStartOffset = lineOffset;
        strippedLines.push(`-- [tnavigator ${activeBlock} stripped]`);

        if (activeBlock === "PYTHON_SCRIPT") {
          pythonLines = [];
        } else if (activeBlock === "ARITHMETIC") {
          arithmeticCountInBlock = 0;
          if (rest.length > 0) {
            const endsSlash = rest.endsWith("/");
            const body = endsSlash ? rest.slice(0, -1).trim() : rest;
            if (body.length > 0) {
              for (const stmt of body.split(";")) {
                const eqIdx = stmt.indexOf("=");
                if (eqIdx > 0) {
                  const targetArray = stmt.slice(0, eqIdx).trim();
                  const expression = stmt.slice(eqIdx + 1).trim();
                  if (targetArray && expression) {
                    arithmeticBlocks.push({
                      targetArray,
                      expression,
                      range: makeRange(lineNum, 1, lineNum, lineLen + 1, lineOffset, lineOffset + lineLen),
                    });
                    arithmeticCountInBlock++;
                  }
                }
              }
            }
            if (endsSlash) {
              if (arithmeticCountInBlock === 0) {
                emptyArithmeticRanges.push(
                  makeRange(blockStartLine, 1, lineNum, lineLen + 1, blockStartOffset, lineOffset + lineLen),
                );
              }
              activeBlock = null;
            }
          }
        } else if (activeBlock === "USER_FUNCTION") {
          if (rest.length > 0) {
            const endsSlash = rest === "/" || rest.endsWith("/");
            const fn = parseUserFunctionLine(
              rest,
              makeRange(lineNum, 1, lineNum, lineLen + 1, lineOffset, lineOffset + lineLen),
            );
            if (fn) userFunctions.push(fn);
            if (endsSlash && rest === "/") {
              activeBlock = null;
            }
          }
        } else {
          // UNCERTAINTY / HM_PARAMETER / HM_OBJECTIVE
          recordTokens = [];
          recordStartLine = lineNum;
          recordStartOffset = lineOffset;
          if (rest.length > 0) {
            const toks = tokenizeRecordLine(rest);
            for (const tok of toks) {
              if (tok === "/") {
                if (recordTokens.length > 0) {
                  flushRecord(lineNum, lineLen + 1, lineOffset + lineLen);
                } else {
                  activeBlock = null;
                  break;
                }
              } else {
                if (recordTokens.length === 0) {
                  recordStartLine = lineNum;
                  recordStartOffset = lineOffset;
                }
                recordTokens.push(tok);
              }
            }
          }
        }

        lineOffset += lineLen + 1;
        continue;
      }

      // Normal ECLIPSE line
      strippedLines.push(rawLine);
      lineOffset += lineLen + 1;
      continue;
    }

    // Inside an active non-python tNavigator block
    if (activeBlock === "ARITHMETIC") {
      // Close if another ECLIPSE/tNav keyword starts without `=`
      if (
        trimmed.length > 0 &&
        !trimmed.includes("=") &&
        trimmed !== "/" &&
        ECLIPSE_BOUNDARY_KEYWORDS.has(firstWordUpper)
      ) {
        if (arithmeticCountInBlock === 0) {
          emptyArithmeticRanges.push(
            makeRange(blockStartLine, 1, lineNum - 1, 1, blockStartOffset, Math.max(blockStartOffset, lineOffset - 1)),
          );
        }
        activeBlock = null;
        // Reprocess this line in outer loop
        i--;
        continue;
      }

      strippedLines.push(`-- [tnavigator ARITHMETIC stripped]`);
      if (trimmed === "/") {
        if (arithmeticCountInBlock === 0) {
          emptyArithmeticRanges.push(
            makeRange(blockStartLine, 1, lineNum, lineLen + 1, blockStartOffset, lineOffset + lineLen),
          );
        }
        activeBlock = null;
      } else if (trimmed.length > 0) {
        const endsWithSlash = trimmed.endsWith("/");
        const body = endsWithSlash ? trimmed.slice(0, -1).trim() : trimmed;
        for (const stmt of body.split(";")) {
          const eqIdx = stmt.indexOf("=");
          if (eqIdx > 0) {
            const targetArray = stmt.slice(0, eqIdx).trim();
            const expression = stmt.slice(eqIdx + 1).trim();
            if (targetArray && expression) {
              arithmeticBlocks.push({
                targetArray,
                expression,
                range: makeRange(lineNum, 1, lineNum, lineLen + 1, lineOffset, lineOffset + lineLen),
              });
              arithmeticCountInBlock++;
            }
          }
        }
      }
      lineOffset += lineLen + 1;
      continue;
    }

    if (activeBlock === "USER_FUNCTION") {
      if (
        trimmed.length > 0 &&
        trimmed !== "/" &&
        !trimmed.includes("=") &&
        !trimmed.includes("(") &&
        ECLIPSE_BOUNDARY_KEYWORDS.has(firstWordUpper)
      ) {
        activeBlock = null;
        i--;
        continue;
      }

      strippedLines.push(`-- [tnavigator USER_FUNCTION stripped]`);
      if (trimmed === "/") {
        activeBlock = null;
      } else if (trimmed.length > 0) {
        const fn = parseUserFunctionLine(
          trimmed,
          makeRange(lineNum, 1, lineNum, lineLen + 1, lineOffset, lineOffset + lineLen),
        );
        if (fn) userFunctions.push(fn);
      }
      lineOffset += lineLen + 1;
      continue;
    }

    // UNCERTAINTY / HM_PARAMETER / HM_OBJECTIVE
    if (
      recordTokens.length === 0 &&
      trimmed.length > 0 &&
      trimmed !== "/" &&
      ECLIPSE_BOUNDARY_KEYWORDS.has(firstWordUpper)
    ) {
      activeBlock = null;
      i--;
      continue;
    }

    strippedLines.push(`-- [tnavigator ${activeBlock} stripped]`);
    if (trimmed.length > 0) {
      const toks = tokenizeRecordLine(trimmed);
      for (const tok of toks) {
        if (tok === "/") {
          if (recordTokens.length > 0) {
            flushRecord(lineNum, lineLen + 1, lineOffset + lineLen);
          } else {
            activeBlock = null;
            break;
          }
        } else {
          if (recordTokens.length === 0) {
            recordStartLine = lineNum;
            recordStartOffset = lineOffset;
          }
          recordTokens.push(tok);
        }
      }
    }

    lineOffset += lineLen + 1;
  }

  // Handle EOF while still inside a block
  if (activeBlock === "PYTHON_SCRIPT") {
    workflowScripts.push(pythonLines.join("\n"));
    unclosedWorkflowRanges.push(
      makeRange(
        blockStartLine,
        1,
        rawLines.length,
        (rawLines[rawLines.length - 1] ?? "").length + 1,
        blockStartOffset,
        lineOffset,
      ),
    );
  } else if (activeBlock === "ARITHMETIC" && arithmeticCountInBlock === 0) {
    emptyArithmeticRanges.push(
      makeRange(
        blockStartLine,
        1,
        rawLines.length,
        (rawLines[rawLines.length - 1] ?? "").length + 1,
        blockStartOffset,
        lineOffset,
      ),
    );
  } else if (recordTokens.length > 0) {
    flushRecord(rawLines.length, (rawLines[rawLines.length - 1] ?? "").length + 1, lineOffset);
  }

  const eclipse = parseEclipse(strippedLines.join("\n"), filename, includeResolver);

  return {
    eclipse,
    arithmeticBlocks,
    userFunctions,
    uncertaintyParams,
    hmObjectives,
    workflowScripts,
    ...(emptyArithmeticRanges.length > 0 ? { emptyArithmeticRanges } : {}),
    ...(unclosedWorkflowRanges.length > 0 ? { unclosedWorkflowRanges } : {}),
  };
}
