// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearLines,
  createLinearCstView,
  getLinearCharSpan,
  getLinearNodeText,
  rawOffsetToRow,
  rawToCharOffset,
  readLinearFirstChild,
  visitVisibleChildren,
  type LinearCstLine,
  type LinearCstView,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { AuxDataRow, AuxDataSection, AuxScriptBlock, AuxScriptCommand, AuxSourceSpan } from "../types.js";

type PowerWorldWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/powerworld/parser.wasm`. */
export function getPowerWorldWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "powerworld");
}

/** Instantiates the native `powerworld` WebAssembly GLR parser asynchronously. */
export async function createPowerWorldWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getPowerWorldWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("powerworld", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated PowerWorld WebAssembly GLR parser. */
export function setPowerWorldWasmParser(parser: PowerWorldWasmParser | null | undefined): void {
  registerPreloadedWasmParser("powerworld", parser as never);
}

/** Returns the cached or pre-loaded PowerWorld WebAssembly GLR parser. */
export function getPowerWorldWasmParser(): PowerWorldWasmParser {
  return getOrLoadLanguageWasmParser("powerworld", import.meta.url, createWasmParserSync);
}

function unquote(val: string): string {
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function makeSpanFromView(
  view: LinearCstView,
  startOffset: number,
  endOffset: number,
  startRow: number,
  endRow: number,
): AuxSourceSpan {
  const startLineChar = rawToCharOffset(view, view.lineStarts[startRow] ?? 0);
  const endLineChar = rawToCharOffset(view, view.lineStarts[endRow] ?? 0);
  return {
    line: startRow + 1,
    column: Math.max(1, startOffset - startLineChar + 1),
    endLine: endRow + 1,
    endColumn: Math.max(1, endOffset - endLineChar + 1),
    startOffset,
    endOffset,
  };
}

function makeNodeSpan(view: LinearCstView, ptr: number, rawOffset: number): AuxSourceSpan {
  const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
  const startRow = rawOffsetToRow(view, rawOffset);
  const endRow = rawOffsetToRow(view, rawOffset + (endOffset - startOffset) * view.encMult);
  return makeSpanFromView(view, startOffset, endOffset, startRow, endRow);
}

function collectLeafTokens(
  view: LinearCstView,
  ptr: number,
  rawOffset: number,
  out: { text: string; startOffset: number; endOffset: number; row: number }[],
): void {
  if (readLinearFirstChild(view.mem32, ptr) === 0) {
    const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
    if (endOffset > startOffset) {
      out.push({
        text: view.sourceCode.slice(startOffset, endOffset),
        startOffset,
        endOffset,
        row: rawOffsetToRow(view, rawOffset),
      });
    }
    return;
  }
  visitVisibleChildren(view, ptr, rawOffset, (cp, coff) => {
    collectLeafTokens(view, cp, coff, out);
  });
}

function parseDataSectionNode(
  view: LinearCstView,
  ptr: number,
  rawOffset: number,
  fieldsOut: string[],
): AuxDataSection {
  let objectType = "";
  const bodyLeaves: { text: string; startOffset: number; endOffset: number; row: number }[] = [];

  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
    if (ct === "Identifier" && !objectType) {
      objectType = getLinearNodeText(view, cp, coff).trim();
    } else if (ct === "FieldName") {
      const f = unquote(getLinearNodeText(view, cp, coff));
      if (f) fieldsOut.push(f);
    } else if (ct === "DataRow") {
      collectLeafTokens(view, cp, coff, bodyLeaves);
    }
  });

  // Group body leaf tokens into rows by line row (and ';' separator), ignoring ',' delimiters
  const rows: AuxDataRow[] = [];
  let curRowNum = -1;
  let curValues: string[] = [];
  let curStart = 0;
  let curEnd = 0;

  const flushRow = () => {
    if (curValues.length === 0) return;
    const record: Record<string, string> = {};
    for (let f = 0; f < fieldsOut.length && f < curValues.length; f++) {
      record[fieldsOut[f]!] = curValues[f]!;
    }
    rows.push({
      values: curValues,
      record,
      span: makeSpanFromView(view, curStart, curEnd, curRowNum, curRowNum),
    });
    curValues = [];
  };

  for (const leaf of bodyLeaves) {
    if (leaf.text === ";") {
      flushRow();
      continue;
    }
    if (leaf.text === ",") continue;
    if (curValues.length > 0 && leaf.row !== curRowNum) {
      flushRow();
    }
    if (curValues.length === 0) {
      curRowNum = leaf.row;
      curStart = leaf.startOffset;
    }
    curEnd = leaf.endOffset;
    curValues.push(unquote(leaf.text));
  }
  flushRow();

  return {
    objectType,
    fields: fieldsOut,
    rows,
    span: makeNodeSpan(view, ptr, rawOffset),
  };
}

function parseScriptBlockNode(view: LinearCstView, ptr: number, rawOffset: number): AuxScriptBlock {
  const commands: AuxScriptCommand[] = [];
  let bodyStart = -1;
  let bodyEnd = -1;

  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
    const tokText = getLinearNodeText(view, cp, coff);
    if (tokText === "{") {
      const [, ce] = getLinearCharSpan(view, cp, coff);
      bodyStart = ce;
    } else if (tokText === "}") {
      const [cs] = getLinearCharSpan(view, cp, coff);
      bodyEnd = cs;
    } else if (ct === "ScriptStatement") {
      let name = "";
      const args: string[] = [];
      visitVisibleChildren(view, cp, coff, (sp, soff, st) => {
        if (st === "Identifier" && !name) {
          name = getLinearNodeText(view, sp, soff).trim();
        } else if (st === "ScriptArg") {
          args.push(unquote(getLinearNodeText(view, sp, soff)));
        }
      });
      if (name) {
        commands.push({
          name,
          args,
          raw: getLinearNodeText(view, cp, coff).replace(/;\s*$/, "").trim(),
          span: makeNodeSpan(view, cp, coff),
        });
      }
    }
  });

  const rawBody = bodyStart >= 0 && bodyEnd >= bodyStart ? view.sourceCode.slice(bodyStart, bodyEnd).trim() : "";

  return {
    commands,
    rawBody,
    span: makeNodeSpan(view, ptr, rawOffset),
  };
}

/**
 * Parses PowerWorld `.aux` sections & script blocks strictly via `parser.wasm` and linear memory CST.
 */
export function parsePowerWorldAuxViaWasm(source: string): {
  dataSections: AuxDataSection[];
  scriptBlocks: AuxScriptBlock[];
} {
  const dataSections: AuxDataSection[] = [];
  const scriptBlocks: AuxScriptBlock[] = [];
  const tree = getPowerWorldWasmParser().parse(source);
  const view = createLinearCstView(tree);
  if (!view) return { dataSections, scriptBlocks };

  const visitTop = (ptr: number, rawOffset: number, typeName: string): void => {
    if (typeName === "DataSection") {
      dataSections.push(parseDataSectionNode(view, ptr, rawOffset, []));
    } else if (typeName === "ScriptBlock") {
      scriptBlocks.push(parseScriptBlockNode(view, ptr, rawOffset));
    } else {
      visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
        visitTop(cp, coff, ct);
      });
    }
  };

  visitVisibleChildren(view, view.rootPtr, 0, (cp, coff, ct) => {
    visitTop(cp, coff, ct);
  });

  return { dataSections, scriptBlocks };
}

/**
 * Parses IEEE CDF lines strictly via `parser.wasm` and zero-allocation linear CST.
 */
export function parsePowerWorldLinearLines(source: string): LinearCstLine[] {
  const tree = getPowerWorldWasmParser().parse(source);
  return collectLinearLines(tree);
}
